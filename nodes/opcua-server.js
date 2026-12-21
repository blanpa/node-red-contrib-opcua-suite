/**
 * OPC UA Server Node
 * Modern OPC UA server implementation
 */

const {
  OPCUAServer,
  Variant,
  DataType,
  StatusCodes,
  coerceLocalizedText,
  resolveNodeId,
  NodeClass,
  VariantArrayType,
} = require("node-opcua");
const { buildVariant, resolveDataType } = require("../lib/opcua-variant");
const { withPkiLock } = require("../lib/pki-lock");
const { permission } = require("../lib/cert-store");
const {
  serverPkiFolder,
  getCertificateManager,
  ownCertificateFile,
  ownCertificateInfo,
  certificateApplicationUri,
} = require("../lib/opcua-pki");
const { registerPkiRoutes } = require("../lib/pki-routes");
const {
  watchWrites,
  FlowMethodCalls,
  DEFAULT_METHOD_TIMEOUT_MS,
} = require("../lib/server-flow-bridge");
const {
  hashPassword,
  parseUsers,
  securitySettings,
  serverSecurityOptions,
} = require("../lib/server-security");

module.exports = function (RED) {
  // ─── Server PKI ───
  // All server nodes share one PKI in the user directory: the server
  // certificate and the client certificates trusted or rejected. Without a
  // user directory (test harnesses) node-opcua's default PKI is used.
  const userDir = RED.settings && RED.settings.userDir;
  const pkiFolder = userDir ? serverPkiFolder(userDir) : "";
  const pki = () =>
    getCertificateManager(pkiFolder, {
      role: "server",
      log: (text) => RED.log && RED.log.info(text),
    });
  // A server disposes its certificate manager on shutdown, which takes one
  // reference; unlike a client it does not take that reference itself.
  const serverReference = () => {
    const cm = pki();
    cm.referenceCounter++;
    return cm;
  };
  if (pkiFolder) {
    registerPkiRoutes(RED, {
      base: "/opcua-server",
      role: "server",
      folder: pkiFolder,
      pki,
      peersPath: "client-certs",
      ownPath: "server-cert",
    });
  }
  // The dialog turns a new password into a hash here; only the hash is
  // stored in the node's credentials.
  if (RED.httpAdmin) {
    RED.httpAdmin.post(
      "/opcua-server/hash-password",
      permission(RED, "flows.write"),
      (req, res) =>
        hashPassword((req.body || {}).password).then(
          (hash) => res.json({ hash }),
          (error) =>
            res.status(error.status || 500).json({ error: error.message }),
        ),
    );
  }

  function OpcUaServerNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    // Configuration
    // Node-RED stores values from <input type="number"> as strings,
    // but node-opcua requires real numbers (otherwise: "expecting a valid port (number)")
    const toPositiveInt = (value, fallback) => {
      const n = parseInt(value, 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };

    const port = toPositiveInt(config.port, 4840);
    const serverName = config.serverName || "Node-RED OPC UA Server";
    // `addMethod` can bind a method handler from a JavaScript body carried
    // in msg.func, which the server evaluates via new Function(). Unlike a
    // Function node that body arrives with the MESSAGE, so any upstream
    // node fed from outside (http in, MQTT, ...) becomes a remote code
    // execution path. It is therefore opt-in per server node.
    const allowMsgFunc =
      config.allowMsgFunc === true || config.allowMsgFunc === "true";
    const maxAllowedSessionNumber = toPositiveInt(
      config.maxAllowedSessionNumber,
      10,
    );
    const maxConnectionsPerEndpoint = toPositiveInt(
      config.maxConnectionsPerEndpoint,
      10,
    );

    // Security modes, anonymous access and users (lib/server-security.js).
    const security = securitySettings(config);
    const { users, problems } = parseUsers(
      node.credentials && node.credentials.users,
    );
    for (const problem of problems) {
      node.warn(`User list: ${problem} (ignored)`);
    }
    if (security.anonymousAccess === "readwrite") {
      node.warn(
        "Anonymous clients may write values and call methods of this server. " +
          "Restrict them under Security → Anonymous access and add users.",
      );
    }
    if (pkiFolder) {
      pki();
      const own = ownCertificateInfo(pkiFolder, "server");
      if (own && own.expiresSoon) {
        node.warn(
          own.daysLeft < 0
            ? `The OPC UA server certificate expired on ${own.validTo.slice(0, 10)}: renew it in the server dialog (Security → Server certificate)`
            : `The OPC UA server certificate expires in ${own.daysLeft} days (${own.validTo.slice(0, 10)}): renew it in the server dialog (Security → Server certificate)`,
        );
      }
    }

    // All server nodes share the server certificate of the PKI, and a server
    // must present the ApplicationURI in its certificate (strict clients
    // refuse it otherwise: BadCertificateUriInvalid). The first server
    // creates the certificate with its own name; later ones, and a renamed
    // one, keep that URI.
    const applicationUri = () =>
      (pkiFolder &&
        certificateApplicationUri(ownCertificateFile(pkiFolder, "server"))) ||
      `urn:Node-RED:${serverName}`;

    // Writes and method calls of clients go out on the second output
    // (lib/server-flow-bridge.js); command results stay on the first.
    const clientActivity = (msg) => node.send([null, msg]);
    const methodCalls = new FlowMethodCalls({
      send: clientActivity,
      warn: (text) => node.warn(text),
      timeoutMs: toPositiveInt(config.methodTimeout, DEFAULT_METHOD_TIMEOUT_MS),
    });

    let server = null;
    let namespace = null;
    let addressSpace = null;
    // Tracks the in-flight startServer() so close() can await it. Without
    // this a redeploy landing between `new OPCUAServer()` and
    // `await server.start()` made shutdown() fail (logged and swallowed)
    // while start() went on to bind the port — with no reference left to
    // ever release it, so the next deploy hit EADDRINUSE.
    let startPromise = null;
    let closing = false;

    // Initialize status
    node.status({ fill: "red", shape: "ring", text: "stopped" });

    // Start server
    async function startServer() {
      try {
        if (closing) return;
        const { options: securityOptions, rolePermissions } =
          serverSecurityOptions(security, users);
        const create = () =>
          new OPCUAServer({
            ...securityOptions,
            ...(pkiFolder
              ? { serverCertificateManager: serverReference() }
              : {}),
            port: port,
            resourcePath: "/UA/NodeRED",
            buildInfo: {
              productName: serverName,
              buildNumber: "1.0.0",
            },
            serverInfo: {
              applicationUri: applicationUri(),
              productUri: "urn:Node-RED:OPCUA-Suite",
            },
            serverCapabilities: { maxSessions: maxAllowedSessionNumber },
            maxConnectionsPerEndpoint: maxConnectionsPerEndpoint,
          });

        // Serialised with every other server and client of this package
        // (lib/pki-lock.js: the first-start certificate race). Created
        // inside the lock too: a server node starting at the same time as
        // the one that creates the server certificate then sees it, and
        // takes its ApplicationURI.
        await withPkiLock(async () => {
          server = create();
          await server.initialize();
        });

        // Get namespace
        addressSpace = server.engine.addressSpace;
        namespace = addressSpace.getOwnNamespace();
        // Who may do what on the nodes the flow adds (all of them: the
        // namespace default covers nodes added later as well).
        if (rolePermissions) {
          namespace.setDefaultRolePermissions(rolePermissions);
        }
        watchWrites(server.engine, namespace.index, clientActivity);

        await server.start();

        // A close() may have been requested while we were starting up.
        // Shut down immediately rather than leaving an orphan listener.
        if (closing) {
          await server.shutdown();
          server = null;
          return;
        }

        const endpointUrl = server.getEndpointUrl();
        node.status({ fill: "green", shape: "dot", text: `Port ${port}` });
        node.log(
          `OPC UA Server started on ${endpointUrl} ` +
            `(security: ${security.securityModes.join(", ")}; ` +
            `anonymous: ${security.anonymousAccess}; users: ${users.size})`,
        );

        // Attach server info to node
        node.server = server;
        node.namespace = namespace;
        node.addressSpace = addressSpace;
        node.endpointUrl = endpointUrl;
      } catch (error) {
        node.error(`Error starting server: ${error.message}`, { error });
        node.status({ fill: "red", shape: "ring", text: "error" });
        throw error;
      }
    }

    // Input handler for server commands
    node.on("input", async function (msg, send, done) {
      try {
        if (!server || !namespace) {
          throw new Error("Server not started");
        }

        const command = msg.command || msg.payload?.command;
        let result;

        switch (command) {
          case "addFolder":
            result = await handleAddFolder(msg, namespace);
            break;

          case "addVariable":
            result = await handleAddVariable(msg, namespace);
            break;

          case "setValue":
            result = await handleSetValue(msg, namespace, addressSpace);
            break;

          case "deleteNode":
            result = await handleDeleteNode(msg, namespace);
            break;

          case "addMethod":
            result = await handleAddMethod(
              msg,
              namespace,
              addressSpace,
              allowMsgFunc,
              methodCalls,
            );
            break;

          case "methodResult":
            result = { payload: msg.payload, ...methodCalls.answer(msg) };
            break;

          case "addObject":
            result = await handleAddObject(msg, namespace);
            break;

          case "getServerInfo":
            result = await handleGetServerInfo(server);
            break;

          case "setWritable":
            result = await handleSetWritable(msg, namespace, addressSpace);
            break;

          case "raiseEvent":
            result = await handleRaiseEvent(msg, namespace, addressSpace);
            break;

          case "getNamespaceIndex":
            result = { namespaceIndex: namespace.index };
            break;

          default:
            throw new Error(`Unknown command: ${command}`);
        }

        Object.assign(msg, result);
        send(msg);
        done();
      } catch (error) {
        node.error(`Server command error: ${error.message}`, msg);
        msg.error = error.message;
        msg.payload = { error: error.message };
        send(msg);
        done(error);
      }
    });

    // Start server
    startPromise = startServer().catch((error) => {
      node.error(`Critical error: ${error.message}`, { error });
    });

    // Cleanup on close
    node.on("close", async function (removed, done) {
      closing = true;
      // Clients waiting for the flow get BadShutdown now, not after the
      // method timeout.
      methodCalls.close();
      // Let a start that is still running finish (or fail) first so we
      // always shut down a fully constructed server.
      if (startPromise) {
        try {
          await startPromise;
        } catch (e) {
          /* already reported */
        }
      }
      if (server) {
        try {
          await server.shutdown();
          node.status({ fill: "red", shape: "ring", text: "stopped" });
          node.log("OPC UA Server stopped");
        } catch (error) {
          node.error(`Error stopping server: ${error.message}`);
        } finally {
          server = null;
          namespace = null;
          addressSpace = null;
        }
      }
      done();
    });
  }

  // Handler functions
  async function handleAddFolder(msg, namespace) {
    const folderName = msg.folderName || msg.payload?.folderName;
    const parentNodeId =
      msg.parentNodeId || msg.payload?.parentNodeId || "ObjectsFolder";

    if (!folderName) {
      throw new Error("folderName missing");
    }

    const folder = namespace.addFolder(parentNodeId, {
      browseName: folderName,
      nodeId: msg.nodeId || undefined,
    });

    return {
      payload: folder.nodeId.toString(),
      nodeId: folder.nodeId.toString(),
      folderName: folderName,
    };
  }

  async function handleAddVariable(msg, namespace) {
    const variableName = msg.variableName || msg.payload?.variableName;
    const parentNodeId =
      msg.parentNodeId || msg.payload?.parentNodeId || "ObjectsFolder";
    const datatype = msg.datatype || msg.payload?.datatype || "Double";
    const initialValue =
      msg.initialValue !== undefined
        ? msg.initialValue
        : msg.payload?.initialValue;

    if (!variableName) {
      throw new Error("variableName missing");
    }

    // An unknown name used to become a Double without a word.
    const dataType = resolveDataType(datatype) ?? DataType.Double;
    // An array (ValueRank 1, any length): msg.arrayType "Array", or an
    // array as initial value. Not for the JSON forms of one ByteString or
    // Int64, which buildVariant keeps scalar.
    const arrayType = msg.arrayType ?? msg.payload?.arrayType;
    let variant =
      initialValue !== undefined
        ? buildVariant(initialValue, dataType, arrayType)
        : null;
    const isArray =
      arrayType === "Array" ||
      arrayType === true ||
      (variant !== null && variant.arrayType === VariantArrayType.Array);
    if (variant === null) {
      variant = isArray
        ? buildVariant([], dataType, "Array")
        : new Variant({ dataType, value: getDefaultValue(dataType) });
    }

    // The standard "Objects" folder only accepts Organizes references
    // (per OPC UA spec). For user-created folders/objects we use HasComponent.
    const parentRef = isStandardObjectsFolder(parentNodeId)
      ? { organizedBy: parentNodeId }
      : { componentOf: parentNodeId };

    const variable = namespace.addVariable({
      ...parentRef,
      browseName: variableName,
      nodeId: msg.nodeId || undefined,
      dataType: dataType,
      ...(isArray ? { valueRank: 1, arrayDimensions: [0] } : {}),
      value: variant,
    });

    return {
      payload: variable.nodeId.toString(),
      nodeId: variable.nodeId.toString(),
      variableName: variableName,
      value: initialValue,
      ...(isArray ? { arrayType: "Array" } : {}),
    };
  }

  /**
   * Resolves the DataType enum value to write with.
   *
   * `msg.datatype` (a name like "Boolean") wins when given. Otherwise the
   * variable's OWN declared DataType is used — note that UAVariable.dataType
   * is a NodeId, not an enum member, so `DataType[node.dataType]` is always
   * undefined. That silently made every datatype-less setValue a Double and
   * therefore made setValue throw on any non-Double variable
   * ("the provided variant must have the expected dataType").
   */
  function resolveSetValueDataType(msg, node, addressSpace) {
    const explicit = resolveDataType(msg.datatype);
    if (explicit !== null) return explicit;
    if (node.dataType && addressSpace) {
      try {
        const basic = addressSpace.findCorrespondingBasicDataType(
          node.dataType,
        );
        if (basic !== undefined && basic !== null) return basic;
      } catch (e) {
        /* fall through to the inference below */
      }
    }
    // Last resort: infer from the JS value rather than assuming Double.
    return inferDataTypeFromValue(msg.payload);
  }

  function inferDataTypeFromValue(value) {
    if (typeof value === "boolean") return DataType.Boolean;
    if (typeof value === "string") return DataType.String;
    if (value instanceof Date) return DataType.DateTime;
    if (typeof value === "number") {
      return Number.isInteger(value) ? DataType.Int32 : DataType.Double;
    }
    return DataType.Double;
  }

  async function handleSetValue(msg, namespace, addressSpace) {
    const nodeId = msg.nodeId || msg.topic;
    const value = msg.payload;

    if (!nodeId) {
      throw new Error("nodeId missing");
    }

    if (value === undefined || value === null) {
      throw new Error("Value missing");
    }

    const node = namespace.findNode(nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    const dataType = resolveSetValueDataType(msg, node, addressSpace);
    const variant = buildVariant(value, dataType);

    node.setValueFromSource(variant);

    return {
      payload: value,
      nodeId: nodeId,
      statusCode: StatusCodes.Good.toString(),
    };
  }

  async function handleDeleteNode(msg, namespace) {
    const nodeId = msg.nodeId || msg.topic;

    if (!nodeId) {
      throw new Error("nodeId missing");
    }

    const node = namespace.findNode(nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    // UAVariable/UAObject have no delete() method; removal goes through
    // the namespace, which also drops the references pointing at the node.
    namespace.deleteNode(node);

    return {
      payload: true,
      nodeId: nodeId,
    };
  }

  async function handleAddMethod(
    msg,
    namespace,
    addressSpace,
    allowMsgFunc,
    methodCalls,
  ) {
    const methodName = msg.methodName || msg.payload?.methodName;
    const parentNodeId = msg.parentNodeId || msg.payload?.parentNodeId;

    if (!methodName) {
      throw new Error("methodName missing");
    }

    // Methods must be a HasComponent of an object, but the standard
    // Objects folder (i=85) only accepts Organizes references — so unlike
    // the other add* commands there is no ObjectsFolder fallback here.
    if (!parentNodeId || isStandardObjectsFolder(parentNodeId)) {
      throw new Error(
        "addMethod requires msg.parentNodeId of an object node (e.g. created via addObject); " +
          "OPC UA does not allow methods directly under the standard Objects folder",
      );
    }

    let parentNode;
    try {
      parentNode = addressSpace.findNode(resolveNodeId(parentNodeId));
    } catch (error) {
      throw new Error(
        `Invalid parentNodeId "${parentNodeId}": ${error.message}`,
      );
    }
    if (!parentNode) {
      throw new Error(`Parent node not found: ${parentNodeId}`);
    }
    if (
      parentNode.nodeClass !== NodeClass.Object &&
      parentNode.nodeClass !== NodeClass.ObjectType
    ) {
      throw new Error(
        `Parent node ${parentNodeId} is not an Object or ObjectType — methods must be attached to an object`,
      );
    }

    const inputArguments = (
      msg.inputArguments ||
      msg.payload?.inputArguments ||
      []
    ).map((arg) => ({
      name: arg.name,
      dataType: DataType[arg.dataType] || DataType.String,
      description: coerceLocalizedText(arg.description || arg.name),
    }));

    const outputArguments = (
      msg.outputArguments ||
      msg.payload?.outputArguments ||
      []
    ).map((arg) => ({
      name: arg.name,
      dataType: DataType[arg.dataType] || DataType.String,
      description: coerceLocalizedText(arg.description || arg.name),
    }));

    const method = namespace.addMethod(parentNode, {
      browseName: methodName,
      nodeId: msg.nodeId || undefined,
      inputArguments: inputArguments,
      outputArguments: outputArguments,
    });

    const funcBody = msg.func || msg.payload?.func;
    const handledBy = msg.handler || msg.payload?.handler;
    if (handledBy !== undefined && handledBy !== "flow") {
      throw new Error(
        `Unknown msg.handler ${JSON.stringify(handledBy)}: "flow" lets the flow answer the calls`,
      );
    }
    if (handledBy === "flow" && funcBody) {
      throw new Error('msg.handler "flow" and msg.func exclude each other');
    }
    if (funcBody && !allowMsgFunc) {
      throw new Error(
        "msg.func is disabled on this server node. It is evaluated as JavaScript " +
          "(new Function) and therefore only safe when every upstream node is trusted. " +
          'Enable "Allow method code from msg.func" in the node configuration to use it.',
      );
    }
    let handler;
    if (funcBody && typeof funcBody === "string") {
      // The function body runs outside module scope, so it gets the
      // node-opcua constructors it needs for its return value as params.
      const userFunc = new Function(
        "inputArguments",
        "context",
        "Variant",
        "DataType",
        "StatusCodes",
        funcBody,
      );
      handler = async (inputArgs, context) => {
        const result = await userFunc(
          inputArgs,
          context,
          Variant,
          DataType,
          StatusCodes,
        );
        return result || { statusCode: StatusCodes.Good, outputArguments: [] };
      };
    } else {
      // Default handler that returns StatusCodes.Good with default-valued
      // outputs. The two parameters are load-bearing: bindMethod
      // callbackifies handlers by ARITY, so this must stay a 2-arg
      // function even though it uses neither argument.
      handler = async (_inputArgs, _context) => ({
        statusCode: StatusCodes.Good,
        outputArguments: outputArguments.map(
          (arg) =>
            new Variant({
              dataType: arg.dataType,
              value: getDefaultValue(arg.dataType),
            }),
        ),
      });
    }
    // bindMethod callbackifies 2-arg async handlers; addMethod itself
    // ignores an onCall option, so binding must happen explicitly. Every
    // call is reported on the second output; with msg.handler "flow" the
    // flow answers it (command "methodResult").
    method.bindMethod(
      methodCalls.handler(
        {
          nodeId: method.nodeId.toString(),
          methodName,
          inputArguments,
          outputArguments,
        },
        handledBy === "flow",
        handler,
      ),
    );

    return {
      payload: method.nodeId.toString(),
      nodeId: method.nodeId.toString(),
      methodName: methodName,
      handler: handledBy === "flow" ? "flow" : funcBody ? "func" : "default",
    };
  }

  async function handleAddObject(msg, namespace) {
    const objectName = msg.objectName || msg.payload?.objectName;
    const parentNodeId =
      msg.parentNodeId || msg.payload?.parentNodeId || "ObjectsFolder";

    if (!objectName) {
      throw new Error("objectName missing");
    }

    const obj = namespace.addObject({
      organizedBy: parentNodeId,
      browseName: objectName,
      nodeId: msg.nodeId || undefined,
    });

    return {
      payload: obj.nodeId.toString(),
      nodeId: obj.nodeId.toString(),
      objectName: objectName,
    };
  }

  async function handleGetServerInfo(server) {
    const serverDiag = server.engine && server.engine.serverDiagnosticsSummary;
    const info = {
      currentSessionCount: serverDiag ? serverDiag.currentSessionCount : 0,
      currentSubscriptionCount: serverDiag
        ? serverDiag.currentSubscriptionCount
        : 0,
      endpointUrl: server.getEndpointUrl(),
      serverState: server.engine.serverStatus.state.toString(),
      buildInfo: server.engine.serverStatus.buildInfo,
    };

    return {
      payload: info,
    };
  }

  async function handleSetWritable(msg, namespace, addressSpace) {
    const nodeId = msg.nodeId || msg.topic;

    if (!nodeId) {
      throw new Error("nodeId missing");
    }

    const variable =
      addressSpace.findNode(nodeId) || namespace.findNode(nodeId);
    if (!variable) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    const AccessLevelFlag = require("node-opcua").AccessLevelFlag;
    variable.accessLevel =
      AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite;
    variable.userAccessLevel =
      AccessLevelFlag.CurrentRead | AccessLevelFlag.CurrentWrite;

    return {
      payload: true,
      nodeId: nodeId,
    };
  }

  async function handleRaiseEvent(msg, namespace, addressSpace) {
    const eventType =
      msg.eventType || msg.payload?.eventType || "BaseEventType";
    const sourceNodeId = msg.sourceNodeId || msg.payload?.sourceNodeId;
    const message = msg.message || msg.payload?.message || "";
    const severity = msg.severity || msg.payload?.severity || 100;

    if (!sourceNodeId) {
      throw new Error("sourceNodeId missing");
    }

    const sourceNode =
      addressSpace.findNode(sourceNodeId) || namespace.findNode(sourceNodeId);
    if (!sourceNode) {
      throw new Error(`Source node not found: ${sourceNodeId}`);
    }

    const eventTypeNode = addressSpace.findEventType(eventType);
    if (!eventTypeNode) {
      throw new Error(`Event type not found: ${eventType}`);
    }

    sourceNode.raiseEvent(eventTypeNode, {
      message: {
        dataType: DataType.LocalizedText,
        value: coerceLocalizedText(message),
      },
      severity: {
        dataType: DataType.UInt16,
        value: severity,
      },
    });

    return {
      payload: true,
      eventType: eventType,
      sourceNodeId: sourceNodeId,
      message: message,
      severity: severity,
    };
  }

  // The standard "Objects" folder (i=85) only allows Organizes references
  // to objects/variables. This helper detects that node by its various
  // possible identifiers so we can pick the correct reference type.
  function isStandardObjectsFolder(parentNodeId) {
    if (!parentNodeId) {
      return false;
    }
    const id = String(parentNodeId);
    return id === "ObjectsFolder" || id === "i=85" || id === "ns=0;i=85";
  }

  function getDefaultValue(dataType) {
    switch (dataType) {
      case DataType.Boolean:
        return false;
      // node-opcua names the 8-bit integers SByte/Byte — the previous
      // DataType.Int8 / DataType.UInt8 labels were `undefined`, so those
      // two types fell through to `null` instead of 0.
      case DataType.SByte:
      case DataType.Byte:
      case DataType.Int16:
      case DataType.Int32:
      case DataType.Int64:
      case DataType.UInt16:
      case DataType.UInt32:
      case DataType.UInt64:
        return 0;
      case DataType.Float:
      case DataType.Double:
        return 0.0;
      case DataType.String:
        return "";
      default:
        return null;
    }
  }

  RED.nodes.registerType("opcua-server", OpcUaServerNode, {
    credentials: { users: { type: "text" } },
  });
};
