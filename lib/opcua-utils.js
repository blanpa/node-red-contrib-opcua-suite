/**
 * OPC UA Utility Functions
 */

const WELL_KNOWN_NODES = {
  RootFolder: "i=84",
  ObjectsFolder: "i=85",
  TypesFolder: "i=86",
  ViewsFolder: "i=87",
  ObjectTypesFolder: "i=88",
  VariableTypesFolder: "i=89",
  DataTypesFolder: "i=90",
  ReferenceTypesFolder: "i=91",
  Server: "i=2253",
  ServerStatus: "i=2256",
};

/**
 * Parses a NodeId string into a NodeId object
 * Supports: ns=2;s=MyVar, ns=2;i=1234, i=84, s=MyVar, RootFolder, etc.
 */
function parseNodeId(nodeIdString) {
  if (!nodeIdString || typeof nodeIdString !== "string") {
    return null;
  }

  // Resolve well-known node names
  if (WELL_KNOWN_NODES[nodeIdString]) {
    nodeIdString = WELL_KNOWN_NODES[nodeIdString];
  }

  try {
    // Format: ns=X;type=value
    //
    // Only the FIRST ";" separates the namespace from the identifier — a
    // String identifier may legitimately contain further semicolons
    // (e.g. "ns=2;s=Line1;Motor"). Splitting on every ";" and taking
    // parts[1] truncated such NodeIds to "Line1".
    if (nodeIdString.includes(";")) {
      const sep = nodeIdString.indexOf(";");
      const head = nodeIdString.substring(0, sep);
      let namespaceIndex = 0;
      let identifierPart = nodeIdString;

      if (head.startsWith("ns=")) {
        namespaceIndex = parseInt(head.substring(3), 10);
        if (!Number.isFinite(namespaceIndex)) return null;
        identifierPart = nodeIdString.substring(sep + 1);
      }

      return parseIdentifier(identifierPart, namespaceIndex);
    }

    // Format without namespace: i=84, s=MyVar
    if (/^[sibg]=/.test(nodeIdString)) {
      return parseIdentifier(nodeIdString, 0);
    }

    // Pure numeric value
    if (/^\d+$/.test(nodeIdString)) {
      return {
        namespaceIndex: 0,
        identifierType: "Numeric",
        value: parseInt(nodeIdString, 10),
      };
    }

    // Treat as string identifier
    return {
      namespaceIndex: 0,
      identifierType: "String",
      value: nodeIdString,
    };
  } catch (error) {
    return null;
  }
}

function parseIdentifier(identifier, namespaceIndex) {
  if (identifier.startsWith("s=")) {
    return {
      namespaceIndex,
      identifierType: "String",
      value: identifier.substring(2),
    };
  } else if (identifier.startsWith("i=")) {
    return {
      namespaceIndex,
      identifierType: "Numeric",
      value: parseInt(identifier.substring(2), 10),
    };
  } else if (identifier.startsWith("g=")) {
    return {
      namespaceIndex,
      identifierType: "Guid",
      value: identifier.substring(2),
    };
  } else if (identifier.startsWith("b=")) {
    return {
      namespaceIndex,
      identifierType: "ByteString",
      value: identifier.substring(2),
    };
  }
  return null;
}

/**
 * Converts a NodeId object to a string
 */
function nodeIdToString(nodeId) {
  if (!nodeId) return "";

  const ns = nodeId.namespaceIndex !== undefined ? nodeId.namespaceIndex : 0;
  let identifier = "";

  if (nodeId.identifierType === "Guid") {
    identifier = `g=${nodeId.value}`;
  } else if (nodeId.identifierType === "ByteString") {
    identifier = `b=${nodeId.value}`;
  } else if (
    nodeId.identifierType === "String" ||
    typeof nodeId.value === "string"
  ) {
    identifier = `s=${nodeId.value}`;
  } else if (
    nodeId.identifierType === "Numeric" ||
    typeof nodeId.value === "number"
  ) {
    identifier = `i=${nodeId.value}`;
  } else {
    identifier = `s=${nodeId.value}`;
  }

  return `ns=${ns};${identifier}`;
}

/**
 * Parses a DataType string (e.g. "Int32", "FloatArray[5,5]")
 */
function parseDataType(datatypeString) {
  if (!datatypeString || typeof datatypeString !== "string") {
    return { name: "Double", dimensions: null };
  }

  const arrayMatch = datatypeString.match(/^(\w+)\[([\d,]+)\]$/);
  if (arrayMatch) {
    const name = arrayMatch[1];
    const dimensions = arrayMatch[2].split(",").map((d) => parseInt(d, 10));
    return { name, dimensions };
  }

  return { name: datatypeString, dimensions: null };
}

/**
 * Creates a real Error in Node-RED format (ME-01).
 *
 * Historically this returned a PLAIN object ({ message, error, stack }), which
 * broke `instanceof Error`, Error.captureStackTrace and Node-RED's `done(err)`
 * (LO-01). It now returns a genuine Error instance while preserving every
 * property current callers rely on:
 *   - .message : the outer message (native Error field)
 *   - .stack   : a real stack captured at this call site (native Error field)
 *   - .error   : the inner error's message string (back-compat for callers that
 *                read err.error and for msg.error consumers in nodes/*.js)
 *   - .cause   : the original Error, when one was passed (standard chaining)
 *
 * Callers in lib/pubsub-config.js and lib/json-encoder.js attach extra fields
 * (.code, .errors, .path) AFTER creation and then `throw` — those continue to
 * work unchanged because Object.assign / direct assignment work on a real Error.
 *
 * @param {string} message - the outer error message
 * @param {Error|null} [error] - an optional inner/original error to wrap
 * @returns {Error}
 */
function createError(message, error = null) {
  const e = new Error(message);
  // Back-compat: callers historically read err.error as the inner message.
  e.error = error ? error.message : undefined;
  if (error) {
    e.cause = error;
  }
  return e;
}

/**
 * Validates an OPC UA endpoint URL
 */
function isValidEndpointUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^opc\.tcp:\/\/[^/]+(:\d+)?(\/.*)?$/.test(url);
}

/**
 * Recursively serializes an OPC UA ExtensionObject (or OpaqueStructure)
 * into a plain JSON-friendly object suitable for Node-RED messages.
 *
 * - Named fields of typed ExtensionObjects become object properties
 * - OpaqueStructure (undecoded) returns { _raw: Buffer, _typeName: '...' }
 * - Nested ExtensionObjects are recursively serialized
 * - Date, Buffer, NodeId and other special types are converted to strings
 */
// Guards against pathological/self-referential value graphs. OPC UA structures
// are trees in practice, but this is decoded network input — an unbounded
// recursion here would take the whole Node-RED process down with a stack
// overflow rather than yielding a bad message.
const MAX_SERIALIZE_DEPTH = 32;

function serializeExtensionObject(extObj, depth = 0, seen = null) {
  if (extObj === null || extObj === undefined) {
    return null;
  }

  if (depth > MAX_SERIALIZE_DEPTH) {
    return { _truncated: true, _reason: "max depth exceeded" };
  }

  if (extObj && typeof extObj === "object") {
    if (!seen) seen = new WeakSet();
    if (seen.has(extObj)) {
      return { _circular: true };
    }
    seen.add(extObj);
  }

  // OpaqueStructure — raw bytes that couldn't be decoded
  if (extObj.constructor && extObj.constructor.name === "OpaqueStructure") {
    return {
      _opaque: true,
      _typeName: extObj.nodeId ? extObj.nodeId.toString() : "unknown",
      _raw: extObj.body ? Buffer.from(extObj.body).toString("base64") : null,
    };
  }

  // If it's not an object, return as-is
  if (typeof extObj !== "object") {
    return extObj;
  }

  // If it's a Date, return ISO string
  if (extObj instanceof Date) {
    return extObj.toISOString();
  }

  // If it's a Buffer, return base64
  if (Buffer.isBuffer(extObj)) {
    return extObj.toString("base64");
  }

  // If it has a toJSON method (some node-opcua types do), use it
  // but NOT for generic objects or ExtensionObjects which we want to flatten
  if (typeof extObj.toJSON === "function" && !extObj.schema) {
    return extObj.toJSON();
  }

  // Array handling
  if (Array.isArray(extObj)) {
    return extObj.map((item) =>
      serializeExtensionObject(item, depth + 1, seen),
    );
  }

  // Typed ExtensionObject with a schema — extract named fields
  const result = {};
  if (extObj.schema && extObj.schema.name) {
    result._typeName = extObj.schema.name;
  }

  // Get all enumerable own properties plus any from the schema fields
  const keys = new Set(Object.keys(extObj));
  if (extObj.schema && extObj.schema.fields) {
    for (const field of extObj.schema.fields) {
      if (field.name) {
        keys.add(field.name);
      }
    }
  }

  for (const key of keys) {
    // Skip internal/private properties
    if (key.startsWith("_") || key === "schema" || key === "nodeId") continue;

    const val = extObj[key];
    if (typeof val === "function") continue;

    if (val === null || val === undefined) {
      result[key] = null;
    } else if (typeof val === "object") {
      result[key] = serializeExtensionObject(val, depth + 1, seen);
    } else {
      result[key] = val;
    }
  }

  return result;
}

/**
 * How long a node's close handler waits for its OPC UA subscription teardown.
 * While the server is unreachable node-opcua holds terminate() requests until
 * the channel is back, so an unbounded await blocked the redeploy past
 * Node-RED's 15 s close timeout. The request stays queued after we stop
 * waiting: it still runs if the shared connection recovers, and is flushed
 * when the last node releases the connection and the client disconnects.
 */
const CLOSE_TERMINATE_TIMEOUT_MS = 2000;

/**
 * Terminates OPC UA subscription handles (monitored items, subscriptions)
 * in parallel, waiting at most `ms` overall. Never rejects.
 *
 * @param {Array<{terminate: Function}|null|undefined>} handles
 * @param {number} [ms=CLOSE_TERMINATE_TIMEOUT_MS]
 * @returns {Promise<void>}
 */
function terminateWithin(handles, ms = CLOSE_TERMINATE_TIMEOUT_MS) {
  const pending = handles
    .filter(Boolean)
    .map((h) => Promise.resolve().then(() => h.terminate()));
  if (pending.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    Promise.allSettled(pending).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * A package node-opcua is built from (node-opcua-types, node-opcua-crypto,
 * ...), resolved from node-opcua itself: this package depends on node-opcua
 * only, and npm may nest those packages below it instead of hoisting them.
 */
function requireOpcua(name) {
  const path = require("path");
  const base = path.dirname(require.resolve("node-opcua"));
  return require(require.resolve(name, { paths: [base] }));
}

module.exports = {
  requireOpcua,
  terminateWithin,
  CLOSE_TERMINATE_TIMEOUT_MS,
  parseNodeId,
  nodeIdToString,
  parseDataType,
  createError,
  isValidEndpointUrl,
  serializeExtensionObject,
  WELL_KNOWN_NODES,
};
