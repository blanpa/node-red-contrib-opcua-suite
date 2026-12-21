/**
 * OPC UA Client Node
 * All-in-One: Read, Write, Subscribe, Browse — single and batch
 *
 * Batch operations:
 *   msg.operation = "readmultiple"  + msg.items = [{nodeId: "ns=2;s=Var1"}, ...]
 *   msg.operation = "writemultiple" + msg.items = [{nodeId: "ns=2;s=Var1", value: 42, datatype: "Int32"}, ...]
 *
 * Single operations (as before):
 *   msg.operation = "read"  + msg.topic/msg.nodeId
 *   msg.operation = "write" + msg.topic/msg.nodeId + msg.payload
 */

const {
  parseNodeId,
  createError,
  terminateWithin,
} = require("../lib/opcua-utils");
const { NodeClass } = require("node-opcua");
const {
  withDeadline,
  timeLeft,
  untilDeadline,
} = require("../lib/message-deadline");

function nodeClassName(nodeClass) {
  if (typeof nodeClass === "string") return nodeClass;
  if (typeof nodeClass === "number")
    return NodeClass[nodeClass] || String(nodeClass);
  return nodeClass != null ? String(nodeClass) : "";
}

// Errors of the overload guard (lib/request-gate.js, _withTimeout): the
// request was refused by the client or not answered in time by a server that
// answers others. Flows can tell them apart by msg.error.code.
function overloadCode(error) {
  const m = (error && error.message) || "";
  if (/Server busy: /.test(m)) return "SERVER_BUSY";
  if (/No answer within \d+ms: .*the connection is kept/.test(m)) {
    return "SERVER_SLOW";
  }
  return null;
}

// msg.operation values that work on the endpoint's shared connection itself
// rather than through it: they run without connecting first.
const CONNECTION_OPERATIONS = new Set([
  "connect",
  "disconnect",
  "reconnect",
  "status",
]);
const SWITCHED_OFF_STATUS = {
  fill: "grey",
  shape: "ring",
  text: "switched off",
};

// DataChangeFilter of a subscribe message (OPC 10000-4, 7.22.2):
// msg.deadband with msg.deadbandType "absolute" (default) or "percent" (of
// the variable's EURange), and msg.trigger "status", "statusvalue" (default)
// or "statusvaluetimestamp". null when the message sets none of them.
const TRIGGERS = {
  status: "Status",
  statusvalue: "StatusValue",
  statusvaluetimestamp: "StatusValueTimestamp",
};
function dataChangeOptions(msg) {
  if (
    msg.deadband === undefined &&
    msg.deadbandType === undefined &&
    msg.trigger === undefined
  ) {
    return null;
  }
  const trigger = String(msg.trigger || "statusvalue").toLowerCase();
  if (!TRIGGERS[trigger]) {
    throw new Error(
      `Unknown trigger "${msg.trigger}" (status, statusvalue, statusvaluetimestamp)`,
    );
  }
  const deadbandType = String(
    msg.deadbandType || (msg.deadband !== undefined ? "absolute" : "none"),
  ).toLowerCase();
  if (!["none", "absolute", "percent"].includes(deadbandType)) {
    throw new Error(
      `Unknown deadbandType "${msg.deadbandType}" (absolute, percent)`,
    );
  }
  const deadband = deadbandType === "none" ? 0 : Number(msg.deadband);
  if (!Number.isFinite(deadband) || deadband < 0) {
    throw new Error(`deadband must be a number >= 0, got ${msg.deadband}`);
  }
  if (deadbandType === "percent" && deadband > 100) {
    throw new Error(`A percent deadband must be 0..100, got ${deadband}`);
  }
  return { trigger, deadbandType, deadband };
}

function dataChangeFilter(options) {
  if (!options) return undefined;
  const {
    DataChangeFilter,
    DataChangeTrigger,
    DeadbandType,
  } = require("node-opcua");
  const type = options.deadbandType;
  return new DataChangeFilter({
    trigger: DataChangeTrigger[TRIGGERS[options.trigger]],
    deadbandType: DeadbandType[type.charAt(0).toUpperCase() + type.slice(1)],
    deadbandValue: options.deadband,
  });
}

/**
 * Resolves when the server has created the monitored item, rejects when it
 * refused it (an unsupported deadband, an unknown NodeId). Before, the node
 * reported "Subscribed" at once and a refusal was never seen by the flow.
 */
function untilMonitoring(mgr, item, what) {
  const created = new Promise((resolve, reject) => {
    item.once("initialized", resolve);
    item.once("err", (message) =>
      reject(new Error(`${what} refused by the server: ${message}`)),
    );
  });
  return mgr._withTimeout
    ? mgr._withTimeout(created, mgr.operationTimeout, what)
    : created;
}

const MONITORING_MODES = {
  disabled: "Disabled",
  sampling: "Sampling",
  reporting: "Reporting",
};

const isBadStatus = (statusCode) =>
  typeof statusCode === "string" && statusCode.startsWith("Bad");

/**
 * A write the server refused (BadTypeMismatch, BadNotWritable, ...) did not
 * happen, so it fails like any other operation: the error reaches a catch
 * node. The result stays on the message (error.result) so the flow still sees
 * the status of every item.
 */
function errorWithResult(message, result) {
  const error = new Error(message);
  error.result = result;
  return error;
}

module.exports = function (RED) {
  function OpcUaClientNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const verboseLog = config.verboseLog !== false;
    // When a read resolves to exactly one item, return the scalar value in
    // msg.payload instead of a single-element array. Overridable per message
    // via msg.unwrapSingle.
    const unwrapSingleDefault = config.unwrapSingle === true;

    const endpointConfig = RED.nodes.getNode(config.endpoint);
    if (!endpointConfig) {
      node.error("Endpoint configuration missing");
      return;
    }

    if (!endpointConfig.getSharedManager) {
      node.error(
        "Endpoint node does not support connection sharing — please update",
      );
      return;
    }

    // Get shared ClientManager from endpoint (connection sharing)
    const clientManager = endpointConfig.getSharedManager({
      applicationName: config.applicationName || "Node-RED OPC UA Client",
      // Passed through as configured: the manager normalises them, and an
      // explicit 0 is meaningful.
      maxReconnectAttempts: config.maxReconnectAttempts,
      reconnectDelay: config.reconnectDelay,
    });

    let subscription = null;
    const monitorItems = new Map();
    // Remembers every active subscribe request (nodeId → sampling options) so
    // the node can transparently replay them after the OPC UA server drops the
    // session (e.g. a Siemens S7 ~60s session timeout) and the manager stands
    // up a fresh one. Without this, data silently stops after a reconnect and a
    // later "subscribe" crashes reusing a subscription bound to the dead
    // session ("expecting a valid session"). See issue #15.
    const subscribedTopics = new Map();
    let resubscribeInFlight = false;

    // Rebuild every remembered subscription on the fresh session. The previous
    // ClientSubscription/ClientMonitoredItem objects are bound to the now-dead
    // session, so we discard them and create new ones from scratch.
    async function resubscribeAll() {
      if (resubscribeInFlight || subscribedTopics.size === 0) return;
      resubscribeInFlight = true;
      try {
        for (const [nodeIdString, opts] of subscribedTopics) {
          if (monitorItems.has(nodeIdString)) continue;
          try {
            await handleSubscribe(
              {
                topic: nodeIdString,
                interval: opts.interval,
                queueSize: opts.queueSize,
                ...(opts.filter
                  ? {
                      trigger: opts.filter.trigger,
                      deadbandType: opts.filter.deadbandType,
                      deadband: opts.filter.deadband,
                    }
                  : {}),
              },
              clientManager,
              (m) => node.send(m),
              node,
              subscription,
              monitorItems,
              (sub) => {
                subscription = sub;
              },
              subscribedTopics,
              false, // announce=false: replay data silently, no "Subscribed" msg
            );
          } catch (err) {
            if (verboseLog) {
              node.warn(
                `Auto re-subscribe failed for ${nodeIdString}: ${err.message}`,
              );
            }
          }
        }
      } finally {
        resubscribeInFlight = false;
      }
    }

    // Expose clientManager for other nodes (Browser, Method, etc.)
    node.clientManager = clientManager;

    node.status({ fill: "red", shape: "ring", text: "not connected" });

    // Status updates via endpoint callback (shared across all clients)
    const statusCallback = (event, error) => {
      switch (event) {
        case "connected":
          node.status({ fill: "green", shape: "dot", text: "connected" });
          break;
        case "disconnected":
          node.status({ fill: "red", shape: "ring", text: "disconnected" });
          // Keep the subscription/monitored items: when node-opcua restores
          // the channel it repairs them in place and data resumes on these
          // very objects. Dropping them here orphaned live server-side items
          // that unsubscribe could no longer reach. If the session has to be
          // replaced instead, "session_recreated" below discards them.
          break;
        case "session_recreated":
          // The manager replaced the session after a reconnect. Rebuild every
          // remembered subscription on the fresh session so data keeps flowing
          // without the flow having to re-send a "subscribe" message.
          subscription = null;
          monitorItems.clear();
          resubscribeAll().catch((err) => {
            if (verboseLog) {
              node.warn(`Re-subscribe after reconnect failed: ${err.message}`);
            }
          });
          break;
        case "reconnecting":
          node.status({ fill: "yellow", shape: "ring", text: "connecting..." });
          break;
        case "switched_off":
          node.status(SWITCHED_OFF_STATUS);
          break;
        case "error":
          if (verboseLog)
            node.error(`OPC UA error: ${error ? error.message : "unknown"}`);
          node.status({ fill: "red", shape: "ring", text: "error" });
          break;
      }
    };
    endpointConfig.registerStatusCallback(statusCallback);

    // If already connected (another client node connected first), update status
    if (clientManager.isConnected) {
      node.status({ fill: "green", shape: "dot", text: "connected" });
    } else if (clientManager.switchedOff) {
      node.status(SWITCHED_OFF_STATUS);
    } else if (config.autoConnect !== false) {
      // Connect proactively on deploy so the status reflects the real
      // connection state immediately, instead of staying "not connected"
      // until the first input message triggers ensureConnected().
      node.status({ fill: "yellow", shape: "ring", text: "connecting..." });
      clientManager.connect().catch((err) => {
        if (verboseLog) node.warn(`Initial connect failed: ${err.message}`);
        // statusCallback("error") already updates the node status via the
        // manager's "error" event; scheduleReconnect() keeps retrying.
      });
    }

    // ─── Input Handler ───

    async function executeOperation(msg, operation, send) {
      let result;

      switch (operation) {
        case "read":
          result = await handleRead(msg, clientManager, {
            unwrapSingle: unwrapSingleDefault,
          });
          break;

        case "readmultiple":
          result = await handleReadMultiple(msg, clientManager, {
            unwrapSingle: unwrapSingleDefault,
          });
          break;

        case "write":
          result = await handleWrite(msg, clientManager);
          break;

        case "writemultiple":
          result = await handleWriteMultiple(msg, clientManager);
          break;

        case "subscribe":
          await handleSubscribe(
            msg,
            clientManager,
            send,
            node,
            subscription,
            monitorItems,
            (sub) => {
              subscription = sub;
            },
            subscribedTopics,
          );
          return undefined;

        case "unsubscribe":
          result = await handleUnsubscribe(
            msg,
            monitorItems,
            subscribedTopics,
            subscription,
            (sub) => {
              subscription = sub;
            },
          );
          break;

        case "setmonitoringmode":
          result = await handleSetMonitoringMode(msg, monitorItems);
          break;

        case "settriggering":
          if (!subscription) throw new Error("No subscription");
          result = await handleSetTriggering(msg, monitorItems, subscription);
          break;

        case "browse":
          result = await handleBrowse(msg, clientManager);
          break;

        case "method":
          result = await handleMethod(msg, clientManager);
          break;

        case "history":
          result = await handleHistory(msg, clientManager);
          break;

        case "historyevents":
          result = await handleHistoryEvents(msg, clientManager);
          break;

        case "historyupdate":
          result = await handleHistoryUpdate(msg, clientManager);
          break;

        case "historydelete":
          result = await handleHistoryDelete(msg, clientManager);
          break;

        case "findservers":
          result = await handleFindServers(msg, clientManager);
          break;

        case "getendpoints":
          result = await handleGetEndpoints(msg, clientManager);
          break;

        case "readattribute":
          result = await handleReadAttribute(msg, clientManager);
          break;

        case "registernodes":
          result = await handleRegisterNodes(msg, clientManager);
          break;

        case "unregisternodes":
          result = await handleUnregisterNodes(msg, clientManager);
          break;

        case "translatebrowsepath":
          result = await handleTranslateBrowsePath(msg, clientManager);
          break;

        default:
          throw new Error(`Unknown operation: ${operation}`);
      }

      return result;
    }

    // A message waits for a connection only as long as its time allows
    // (see lib/message-deadline); the connect goes on for the next ones.
    async function ensureConnected() {
      if (!clientManager.isConnected) {
        await untilDeadline(
          clientManager.connect(),
          "connection to the server",
        );
      }
    }

    function connectionStatus() {
      if (clientManager.switchedOff) return SWITCHED_OFF_STATUS;
      return clientManager.isConnected
        ? { fill: "green", shape: "dot", text: "connected" }
        : { fill: "red", shape: "ring", text: "disconnected" };
    }

    // msg.operation "status" reports the connection (OpcUaClientManager
    // .status()). "connect" / "disconnect" / "reconnect": switch the
    // endpoint's connection on, off, or close and reopen it. The connection
    // is shared by every node on the endpoint, so they all follow; switched
    // off, it stays down until "connect" or "reconnect" (see
    // OpcUaClientManager.switchOff()). A connect that takes longer than the
    // message's time goes on in the background.
    async function controlConnection(operation) {
      if (operation === "status") {
        return { payload: await clientManager.status() };
      }
      if (operation === "disconnect") {
        await clientManager.switchOff();
        return { payload: "disconnected" };
      }
      await withDeadline(messageTimeout, () =>
        untilDeadline(
          operation === "connect"
            ? clientManager.switchOn()
            : clientManager.restart(),
          "connection to the server",
        ),
      );
      return { payload: "connected" };
    }

    // Every message gets its value or an error within the endpoint's
    // operation timeout: waits for a connection, reconnects and retries
    // all count against it.
    const messageTimeout =
      Number(endpointConfig.operationTimeout) ||
      Number(clientManager.operationTimeout) ||
      10000;

    // DEBT-01: the entire retry loop / single-flight lock / exponential-backoff
    // policy lives in OpcUaClientManager.reconnect(). The retryAttempts config
    // value (0 = infinite) is forwarded as opts.maxAttempts by the input
    // handler below so existing user configuration keeps working unchanged.
    const retryAttempts = Number(config.retryAttempts) || 0;

    // Bounded operation-level retry: a single session drop under concurrent
    // load can outlast one retry (a second drop can land during the first
    // reconnect). Retry connection-lost operations up to maxOperationRetries
    // times with exponential backoff before surfacing the error.
    const maxOperationRetries =
      config.maxOperationRetries != null
        ? Number(config.maxOperationRetries)
        : 3;
    const retryBackoffMs = Number(config.retryBackoffMs) || 100;

    node.on("input", async function (msg, send, done) {
      const operation = (
        msg.operation ||
        config.defaultOperation ||
        "read"
      ).toLowerCase();

      // Reflect the resolved operation on the output so downstream nodes can
      // branch (read / write / browse / …). Handlers that run a more specific
      // variant (e.g. readmultiple) override this via Object.assign below, and
      // the error path keeps it set too.
      msg.operation = operation;

      const isConnLost = (error) =>
        clientManager._isConnectionLostError &&
        clientManager._isConnectionLostError(error);

      try {
        // Bounded retry loop. Each iteration: ensure connected, run the op.
        // On a connection-lost error (and while retries remain) reconnect,
        // back off, and try again. Non-connection errors propagate at once,
        // and so does any error once the message's time is up: an operation
        // that timed out is not sent again.
        const result = CONNECTION_OPERATIONS.has(operation)
          ? await controlConnection(operation)
          : await withDeadline(messageTimeout, async () => {
              let attempt = 0;
              for (;;) {
                try {
                  await ensureConnected();
                  return await executeOperation(msg, operation, send);
                } catch (error) {
                  if (
                    !isConnLost(error) ||
                    attempt >= maxOperationRetries ||
                    timeLeft() <= 0
                  ) {
                    throw error;
                  }
                  attempt++;
                  if (verboseLog) {
                    node.warn(
                      `Connection lost (${error.message}) – reconnect attempt ` +
                        `${attempt}/${maxOperationRetries}...`,
                    );
                  }
                  node.status({
                    fill: "yellow",
                    shape: "ring",
                    text: "reconnecting...",
                  });
                  try {
                    await untilDeadline(
                      clientManager.reconnect({
                        reason: "session-lost",
                        maxAttempts: retryAttempts,
                      }),
                      "connection to the server",
                    );
                  } catch (reconnectErr) {
                    // Reconnect itself failed; if no retries remain surface it,
                    // otherwise the loop's next ensureConnected() will try again.
                    if (attempt >= maxOperationRetries || timeLeft() <= 0) {
                      throw reconnectErr;
                    }
                  }
                  // Exponential backoff (capped) so we don't hammer a flapping link.
                  const backoff = Math.min(
                    retryBackoffMs * 2 ** (attempt - 1),
                    2000,
                  );
                  await new Promise((r) =>
                    setTimeout(r, Math.max(0, Math.min(backoff, timeLeft()))),
                  );
                }
              }
            });

        if (result === undefined) {
          done();
          return;
        }

        Object.assign(msg, result);
        node.status(connectionStatus());
        send(msg);
        done();
      } catch (error) {
        const overload = overloadCode(error);
        const switchedOff = error && error.code === "SWITCHED_OFF";
        if (switchedOff) {
          // Not a fault: the flow switched the connection off.
          node.status(SWITCHED_OFF_STATUS);
        } else if (overload) {
          // The connection is fine, the server has too much to do: the
          // request was not sent or not answered in time. done(error) below
          // still logs it and reaches a catch node.
          node.status({ fill: "yellow", shape: "ring", text: "server busy" });
        } else {
          node.error(`Operation error: ${error.message}`);
          node.status({ fill: "red", shape: "ring", text: "error" });
        }
        if (error.result) Object.assign(msg, error.result);
        msg.error = createError(error.message, error);
        const code = overload || (switchedOff ? "SWITCHED_OFF" : null);
        if (code) msg.error.code = code;
        send(msg);
        done(error);
      }
    });

    // ─── Cleanup ───

    node.on("close", async function (removed, done) {
      // Bounded: offline, node-opcua holds terminate() until reconnect.
      await terminateWithin([...monitorItems.values(), subscription]);
      monitorItems.clear();
      subscription = null;

      // Unregister status callback and release shared connection
      if (endpointConfig.unregisterStatusCallback) {
        endpointConfig.unregisterStatusCallback(statusCallback);
      }
      if (endpointConfig.releaseSharedManager) {
        try {
          await endpointConfig.releaseSharedManager();
        } catch (e) {
          /* ignore */
        }
      }
      done();
    });
  }

  // ─── Single Read ───

  async function handleRead(msg, mgr, opts = {}) {
    // If msg.items is present, automatically switch to readmultiple
    if (msg.items && Array.isArray(msg.items) && msg.items.length > 0) {
      return handleReadMultiple(msg, mgr, opts);
    }

    const nodeIdString = msg.topic || msg.nodeId;
    if (!nodeIdString) {
      throw new Error("NodeId missing (msg.topic or msg.nodeId)");
    }

    const nodeId = parseNodeId(nodeIdString);
    if (!nodeId) throw new Error(`Invalid NodeId: ${nodeIdString}`);

    const result = await mgr.read(nodeId);
    return {
      payload: result.value,
      statusCode: result.statusCode,
      sourceTimestamp: result.sourceTimestamp,
      serverTimestamp: result.serverTimestamp,
      nodeId: nodeIdString,
    };
  }

  // ─── Multiple Read ───

  async function handleReadMultiple(msg, mgr, opts = {}) {
    // Support msg.payload as items source:
    //   Array: [{nodeId: "ns=1;s=Var1"}, ...]
    //   Object: {"Temp": "ns=1;s=Temp", "Press": "ns=1;s=Press"}
    let items = msg.items;
    if (
      (!items || !Array.isArray(items) || items.length === 0) &&
      msg.payload
    ) {
      if (
        Array.isArray(msg.payload) &&
        msg.payload.length > 0 &&
        msg.payload[0].nodeId
      ) {
        items = msg.payload;
      } else if (
        typeof msg.payload === "object" &&
        !Array.isArray(msg.payload)
      ) {
        items = Object.entries(msg.payload).map(([name, nodeId]) => ({
          nodeId: typeof nodeId === "string" ? nodeId : nodeId.nodeId,
          name: name,
          datatype: typeof nodeId === "object" ? nodeId.datatype : undefined,
        }));
      }
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new Error("msg.items or msg.payload with NodeIds missing");
    }

    // Extract and validate NodeIds from items
    const nodeIds = items.map((item, idx) => {
      const nodeIdStr = item.nodeId || item.topic;
      if (!nodeIdStr) throw new Error(`Item[${idx}]: nodeId missing`);
      const nodeId = parseNodeId(nodeIdStr);
      if (!nodeId)
        throw new Error(`Item[${idx}]: Invalid NodeId: ${nodeIdStr}`);
      return nodeId;
    });

    const results = await mgr.readMultiple(nodeIds);

    // Merge results with original item info
    const enrichedResults = results.map((r, idx) => ({
      ...r,
      itemName: items[idx].itemName || items[idx].name || undefined,
    }));

    // Unwrap: when exactly one item was read and unwrapping is requested,
    // return the scalar value in msg.payload (with its metadata flattened)
    // instead of a single-element array. msg.unwrapSingle overrides the
    // node-level default.
    const unwrap =
      msg.unwrapSingle !== undefined ? msg.unwrapSingle : opts.unwrapSingle;
    if (unwrap && enrichedResults.length === 1) {
      const single = enrichedResults[0];
      return {
        payload: single.value,
        dataType: single.dataType,
        statusCode: single.statusCode,
        sourceTimestamp: single.sourceTimestamp,
        serverTimestamp: single.serverTimestamp,
        nodeId: single.nodeId,
        itemName: single.itemName,
        operation: "readmultiple",
        count: 1,
      };
    }

    return {
      payload: enrichedResults,
      operation: "readmultiple",
      count: enrichedResults.length,
    };
  }

  // ─── Single Write ───

  async function handleWrite(msg, mgr) {
    // If msg.items is present, automatically switch to writemultiple
    if (msg.items && Array.isArray(msg.items) && msg.items.length > 0) {
      return handleWriteMultiple(msg, mgr);
    }

    const nodeIdString = msg.topic || msg.nodeId;
    if (!nodeIdString) {
      throw new Error("NodeId missing (msg.topic or msg.nodeId)");
    }

    const value = msg.payload;
    if (value === undefined || value === null) {
      throw new Error("Value missing (msg.payload)");
    }

    const nodeId = parseNodeId(nodeIdString);
    if (!nodeId) throw new Error(`Invalid NodeId: ${nodeIdString}`);

    const result = await mgr.write(
      nodeId,
      value,
      msg.datatype || null,
      msg.dataTypeNodeId || null,
      msg.arrayType || null,
    );
    const output = {
      payload: value,
      statusCode: result.statusCode,
      nodeId: nodeIdString,
    };
    if (isBadStatus(result.statusCode)) {
      throw errorWithResult(
        `Write to ${nodeIdString} rejected: ${result.statusCode}`,
        output,
      );
    }
    return output;
  }

  // ─── Multiple Write ───

  async function handleWriteMultiple(msg, mgr) {
    // Support msg.payload as items source:
    //   Array: [{nodeId: "ns=1;s=Var1", value: 42, datatype: "Int32"}, ...]
    //   Object: {"ns=1;s=Temp": {value: 25.5, datatype: "Double"}, ...}
    let items = msg.items;
    if (
      (!items || !Array.isArray(items) || items.length === 0) &&
      msg.payload
    ) {
      if (
        Array.isArray(msg.payload) &&
        msg.payload.length > 0 &&
        msg.payload[0].nodeId
      ) {
        items = msg.payload;
      } else if (
        typeof msg.payload === "object" &&
        !Array.isArray(msg.payload)
      ) {
        items = Object.entries(msg.payload).map(([nodeId, valObj]) => {
          if (
            typeof valObj === "object" &&
            valObj !== null &&
            valObj.value !== undefined
          ) {
            return {
              nodeId,
              value: valObj.value,
              datatype: valObj.datatype || null,
              dataTypeNodeId: valObj.dataTypeNodeId || null,
              arrayType: valObj.arrayType || null,
              name: valObj.name,
            };
          }
          return { nodeId, value: valObj };
        });
      }
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new Error("msg.items or msg.payload with write data missing");
    }

    // Validate items
    const writeItems = items.map((item, idx) => {
      const nodeIdStr = item.nodeId || item.topic;
      if (!nodeIdStr) throw new Error(`Item[${idx}]: nodeId missing`);
      const nodeId = parseNodeId(nodeIdStr);
      if (!nodeId)
        throw new Error(`Item[${idx}]: Invalid NodeId: ${nodeIdStr}`);
      if (item.value === undefined || item.value === null) {
        throw new Error(`Item[${idx}]: value missing`);
      }
      return {
        nodeId: nodeId,
        value: item.value,
        datatype: item.datatype || null,
        dataTypeNodeId: item.dataTypeNodeId || null,
        arrayType: item.arrayType || null,
      };
    });

    const results = await mgr.writeMultiple(writeItems);

    const enrichedResults = results.map((r, idx) => ({
      ...r,
      itemName: items[idx].itemName || items[idx].name || undefined,
    }));

    const output = {
      payload: enrichedResults,
      operation: "writemultiple",
      count: enrichedResults.length,
    };
    const rejected = enrichedResults.filter((r) => isBadStatus(r.statusCode));
    if (rejected.length > 0) {
      const first = rejected[0];
      throw errorWithResult(
        `${rejected.length} of ${enrichedResults.length} writes rejected ` +
          `(first: ${first.nodeId}: ${first.statusCode})`,
        output,
      );
    }
    return output;
  }

  // ─── Subscribe ───

  async function handleSubscribe(
    msg,
    mgr,
    send,
    node,
    subscription,
    monitorItems,
    setSubscription,
    subscribedTopics,
    announce = true,
  ) {
    const nodeIdString = msg.topic || msg.nodeId;
    if (!nodeIdString) throw new Error("NodeId missing");

    const nodeId = parseNodeId(nodeIdString);
    if (!nodeId) throw new Error(`Invalid NodeId: ${nodeIdString}`);

    const interval = msg.interval || 1000;
    const queueSize = msg.queueSize || 10;
    const filter = dataChangeOptions(msg);

    // Remember this subscription so it can be replayed after a reconnect.
    if (subscribedTopics) {
      subscribedTopics.set(nodeIdString, { interval, queueSize, filter });
    }

    if (!subscription) {
      subscription = await mgr.createSubscription({
        interval,
        maxNotificationsPerPublish: queueSize,
      });
      setSubscription(subscription);
    }

    if (monitorItems.has(nodeIdString)) {
      if (announce) {
        send({
          ...msg,
          payload: "Already subscribed",
          nodeId: nodeIdString,
        });
      }
      return;
    }

    const { ClientMonitoredItem } = require("node-opcua");
    const opcuaNodeId = mgr._toOpcUaNodeId(nodeId);

    const monitorItem = ClientMonitoredItem.create(
      subscription,
      { nodeId: opcuaNodeId, attributeId: 13 },
      {
        samplingInterval: interval,
        discardOldest: true,
        queueSize,
        filter: dataChangeFilter(filter),
      },
    );

    monitorItem.on("changed", (dataValue) => {
      send({
        // Route through the manager's serializer so a struct variable yields
        // the same plain-JSON payload on "subscribe" as it does on "read".
        payload: mgr._serializeValue
          ? mgr._serializeValue(dataValue.value?.value)
          : dataValue.value?.value,
        statusCode: dataValue.statusCode?.toString(),
        sourceTimestamp: dataValue.sourceTimestamp,
        serverTimestamp: dataValue.serverTimestamp,
        nodeId: nodeIdString,
        operation: "subscribe",
      });
    });

    // Registered before waiting for the server, so a second subscribe of the
    // same topic meanwhile (a replay after a reconnect, a message) finds it.
    monitorItems.set(nodeIdString, monitorItem);
    try {
      await untilMonitoring(
        mgr,
        monitorItem,
        `Subscription of ${nodeIdString}`,
      );
    } catch (error) {
      if (monitorItems.get(nodeIdString) === monitorItem) {
        monitorItems.delete(nodeIdString);
      }
      // A refused item is not replayed after a reconnect either.
      if (subscribedTopics && /refused by the server/.test(error.message)) {
        subscribedTopics.delete(nodeIdString);
      }
      try {
        await monitorItem.terminate();
      } catch (e) {
        /* already terminated by node-opcua */
      }
      throw error;
    }

    if (announce) send({ ...msg, payload: "Subscribed", nodeId: nodeIdString });
  }

  // ─── Monitoring mode and triggering ───

  /**
   * SetMonitoringMode (OPC 10000-4, 5.12.4): "disabled" stops sampling,
   * "sampling" samples without reporting (for triggered items), "reporting"
   * resumes. For msg.topic, or for every subscribed item without one.
   */
  async function handleSetMonitoringMode(msg, monitorItems) {
    const mode = String(msg.monitoringMode || "").toLowerCase();
    if (!MONITORING_MODES[mode]) {
      throw new Error(
        `msg.monitoringMode must be disabled, sampling or reporting, got "${msg.monitoringMode}"`,
      );
    }
    const topic = msg.topic || msg.nodeId;
    const items = topic
      ? [[topic, monitorItems.get(topic)]]
      : [...monitorItems.entries()];
    if (!items.length || !items[0][1]) {
      throw new Error(`Not subscribed: ${topic || "no subscribed items"}`);
    }
    const { MonitoringMode } = require("node-opcua");
    const results = [];
    for (const [nodeId, item] of items) {
      const statusCode = await item.setMonitoringMode(
        MonitoringMode[MONITORING_MODES[mode]],
      );
      results.push({ nodeId, statusCode: String(statusCode) });
    }
    const rejected = results.filter((r) => isBadStatus(r.statusCode));
    if (rejected.length) {
      throw errorWithResult(
        `Monitoring mode refused for ${rejected[0].nodeId}: ${rejected[0].statusCode}`,
        { payload: results },
      );
    }
    return { payload: results, monitoringMode: mode };
  }

  /**
   * SetTriggering (OPC 10000-4, 5.12.5): the items in msg.links report
   * whenever msg.topic reports. Link items set to "sampling" so they report
   * only then. msg.removeLinks removes links. All must be subscribed.
   */
  async function handleSetTriggering(msg, monitorItems, subscription) {
    const topic = msg.topic || msg.nodeId;
    const lookup = (nodeId) => {
      const item = monitorItems.get(nodeId);
      if (!item) throw new Error(`Not subscribed: ${nodeId}`);
      return item;
    };
    const trigger = lookup(topic);
    const add = (msg.links || []).map(lookup);
    const remove = (msg.removeLinks || []).map(lookup);
    if (!add.length && !remove.length) {
      throw new Error(
        "msg.links or msg.removeLinks must list subscribed NodeIds",
      );
    }
    const response = await subscription.setTriggering(
      trigger,
      add.length ? add : null,
      remove.length ? remove : null,
    );
    const statuses = [
      ...(response.addResults || []),
      ...(response.removeResults || []),
    ].map(String);
    const bad = statuses.find((c) => isBadStatus(c));
    if (bad) throw new Error(`Triggering refused: ${bad}`);
    return {
      payload: {
        trigger: topic,
        added: msg.links || [],
        removed: msg.removeLinks || [],
      },
    };
  }

  // ─── Unsubscribe ───

  async function handleUnsubscribe(
    msg,
    monitorItems,
    subscribedTopics,
    subscription,
    setSubscription,
  ) {
    const nodeIdString = msg.topic || msg.nodeId;
    if (!nodeIdString) throw new Error("NodeId missing");

    // Stop replaying this topic on future reconnects, even if it is currently
    // disconnected (no live monitored item to terminate).
    if (subscribedTopics) subscribedTopics.delete(nodeIdString);

    const monitorItem = monitorItems.get(nodeIdString);
    if (!monitorItem) {
      return { nodeId: nodeIdString, payload: "Not subscribed" };
    }

    await monitorItem.terminate();
    monitorItems.delete(nodeIdString);

    // Dropping the last monitored item leaves an empty ClientSubscription that
    // the server keeps publishing keep-alives for until its lifetime expires.
    if (monitorItems.size === 0 && subscription && setSubscription) {
      try {
        await subscription.terminate();
      } catch (e) {
        /* ignore — a stale session throws here */
      }
      setSubscription(null);
    }

    return { nodeId: nodeIdString, payload: "Unsubscribed" };
  }

  // ─── Browse ───

  async function handleBrowse(msg, mgr) {
    const nodeIdString = msg.topic || msg.nodeId || "RootFolder";
    const nodeId = parseNodeId(nodeIdString);
    if (!nodeId) throw new Error(`Invalid NodeId: ${nodeIdString}`);

    const references = await mgr.browse(nodeId);
    return {
      payload: references.map((ref) => ({
        browseName: ref.browseName?.name || "",
        nodeId: ref.nodeId?.toString() || "",
        // ReferenceDescription.nodeClass is a NodeClass enum value; emit the
        // readable name so the output matches the Browse Client node.
        nodeClass: nodeClassName(ref.nodeClass),
        typeDefinition: ref.typeDefinition?.toString() || "",
        isForward: ref.isForward || false,
      })),
      references,
      nodeId: nodeIdString,
      count: references.length,
    };
  }

  // ─── Method Call ───

  async function handleMethod(msg, mgr) {
    const objectId = msg.objectNodeId || msg.topic;
    const methodId = msg.methodNodeId;
    if (!objectId) throw new Error("objectNodeId missing");
    if (!methodId) throw new Error("methodNodeId missing");

    const objParsed = parseNodeId(objectId);
    const methParsed = parseNodeId(methodId);
    if (!objParsed) throw new Error(`Invalid Object NodeId: ${objectId}`);
    if (!methParsed) throw new Error(`Invalid Method NodeId: ${methodId}`);

    const args = msg.inputArguments || msg.payload || [];
    const result = await mgr.callMethod(
      objParsed,
      methParsed,
      Array.isArray(args) ? args : [args],
    );

    return {
      payload: result.outputArguments.map((a) => a.value),
      methodResult: result,
      statusCode: result.statusCode,
    };
  }

  // ─── History Read ───

  function historyNode(msg) {
    const nodeIdString = msg.topic || msg.nodeId;
    if (!nodeIdString) throw new Error("NodeId missing");
    const nodeId = parseNodeId(nodeIdString);
    if (!nodeId) throw new Error(`Invalid NodeId: ${nodeIdString}`);
    return { nodeId, nodeIdString };
  }

  function historyRange(msg) {
    return {
      startTime:
        msg.startTime ||
        msg.payload?.startTime ||
        new Date(Date.now() - 3600000),
      endTime: msg.endTime || msg.payload?.endTime || new Date(),
    };
  }

  /**
   * HistoryRead of values (OPC 10000-11): raw values between startTime and
   * endTime; with msg.aggregate the server's aggregate over intervals of
   * msg.processingInterval ms; with msg.timestamps the values at those times.
   * Continuation points are followed up to msg.maxValues values.
   */
  async function handleHistory(msg, mgr) {
    const { nodeId, nodeIdString } = historyNode(msg);
    const { startTime, endTime } = historyRange(msg);
    const maxValues = msg.maxValues || 1000;
    let result;
    let kind = "raw";
    if (Array.isArray(msg.timestamps)) {
      kind = "attime";
      result = await mgr.historyReadAtTime(nodeId, msg.timestamps, {
        useSimpleBounds: msg.useSimpleBounds,
      });
    } else if (msg.aggregate) {
      kind = "processed";
      result = await mgr.historyReadProcessed(
        nodeId,
        startTime,
        endTime,
        msg.aggregate,
        msg.processingInterval || 0,
        { maxValues },
      );
    } else {
      result = await mgr.historyRead(nodeId, startTime, endTime, {
        maxValues,
        returnBounds: msg.returnBounds,
        isReadModified: msg.isReadModified,
      });
    }
    return {
      payload: result.values,
      statusCode: result.statusCode,
      nodeId: nodeIdString,
      count: result.count,
      historyType: kind,
    };
  }

  /** Stored events of an event notifier (msg.topic, default the Server). */
  async function handleHistoryEvents(msg, mgr) {
    const { nodeId, nodeIdString } = historyNode({
      topic: msg.topic || msg.nodeId || "i=2253",
    });
    const { startTime, endTime } = historyRange(msg);
    const result = await mgr.historyReadEvents(nodeId, startTime, endTime, {
      fields: msg.eventFields,
      eventType: msg.eventType,
      maxValues: msg.maxValues || 1000,
    });
    return {
      payload: result.events,
      statusCode: result.statusCode,
      nodeId: nodeIdString,
      count: result.count,
    };
  }

  /**
   * HistoryUpdate: msg.payload is the list of { value, sourceTimestamp }
   * to store; msg.updateType "insert", "replace" or "update" (default).
   */
  async function handleHistoryUpdate(msg, mgr) {
    const { nodeId, nodeIdString } = historyNode(msg);
    return historyUpdateResult(nodeIdString, () =>
      mgr.historyUpdateData(nodeId, msg.payload, msg.updateType || "update", {
        dataType: msg.datatype || msg.dataType || null,
      }),
    );
  }

  /** The status of every value is msg.payload, also when one was refused. */
  async function historyUpdateResult(nodeIdString, update) {
    const out = (r) => ({
      payload: r.operationResults,
      statusCode: r.statusCode,
      nodeId: nodeIdString,
    });
    try {
      return out(await update());
    } catch (error) {
      if (!error.result) throw error;
      throw errorWithResult(error.message, out(error.result));
    }
  }

  /** Deletes stored values: msg.timestamps, else startTime..endTime. */
  async function handleHistoryDelete(msg, mgr) {
    const { nodeId, nodeIdString } = historyNode(msg);
    const range = Array.isArray(msg.timestamps)
      ? { times: msg.timestamps }
      : (() => {
          if (!msg.startTime || !msg.endTime) {
            throw new Error(
              "historydelete needs msg.startTime and msg.endTime, or msg.timestamps",
            );
          }
          return { startTime: msg.startTime, endTime: msg.endTime };
        })();
    return historyUpdateResult(nodeIdString, () =>
      mgr.historyDelete(nodeId, range),
    );
  }

  // ─── Get Endpoints ───

  async function handleGetEndpoints(msg, mgr) {
    const url = msg.endpointUrl || msg.payload;
    const endpoints = await mgr.getEndpoints(url || undefined);
    return { payload: endpoints, count: endpoints.length };
  }

  /**
   * FindServers on msg.discoveryUrl (else the endpoint); with
   * msg.onNetwork = true FindServersOnNetwork of a LDS-ME, filtered by
   * msg.capabilities.
   */
  async function handleFindServers(msg, mgr) {
    const url =
      msg.discoveryUrl ||
      (typeof msg.payload === "string" ? msg.payload : undefined);
    const servers = msg.onNetwork
      ? await mgr.findServersOnNetwork(url, { capabilities: msg.capabilities })
      : await mgr.findServers(url, { serverUris: msg.serverUris });
    return { payload: servers, count: servers.length };
  }

  // ─── Read Attribute ───

  async function handleReadAttribute(msg, mgr) {
    const nodeIdString = msg.topic || msg.nodeId;
    if (!nodeIdString) throw new Error("NodeId missing");
    const nodeId = parseNodeId(nodeIdString);
    if (!nodeId) throw new Error(`Invalid NodeId: ${nodeIdString}`);

    const attributeId = msg.attributeId || "Value";
    const result = await mgr.readAttribute(nodeId, attributeId);
    return {
      payload: result.value,
      statusCode: result.statusCode,
      nodeId: nodeIdString,
    };
  }

  // ─── Register Nodes ───

  async function handleRegisterNodes(msg, mgr) {
    const items = msg.items || [{ nodeId: msg.topic || msg.nodeId }];
    const nodeIds = items.map((i) => {
      const nid = parseNodeId(i.nodeId || i.topic);
      if (!nid) throw new Error(`Invalid NodeId: ${i.nodeId}`);
      return nid;
    });
    const registered = await mgr.registerNodes(nodeIds);
    return { payload: registered, operation: "registernodes" };
  }

  // ─── Unregister Nodes ───

  async function handleUnregisterNodes(msg, mgr) {
    const items = msg.items || [{ nodeId: msg.topic || msg.nodeId }];
    const nodeIds = items.map((i) => {
      const nid = parseNodeId(i.nodeId || i.topic);
      if (!nid) throw new Error(`Invalid NodeId: ${i.nodeId}`);
      return nid;
    });
    await mgr.unregisterNodes(nodeIds);
    return { payload: true, operation: "unregisternodes" };
  }

  // ─── Translate Browse Path ───

  async function handleTranslateBrowsePath(msg, mgr) {
    const startNodeId = msg.startNodeId || msg.topic || "i=84";
    const browsePath = msg.browsePath || msg.payload;
    if (!browsePath) throw new Error("browsePath missing");

    const startParsed = parseNodeId(startNodeId);
    if (!startParsed) throw new Error(`Invalid Start NodeId: ${startNodeId}`);

    const result = await mgr.translateBrowsePath(startParsed, browsePath);
    return { payload: result.targets, statusCode: result.statusCode };
  }

  RED.nodes.registerType("opcua-client", OpcUaClientNode);
};
