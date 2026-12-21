"use strict";

/**
 * What clients do on the embedded server, handed to the flow (the server
 * node's second output):
 *
 *  - every Write a client makes to a Value of the flow's namespace, once
 *    the server accepted it (watchWrites);
 *  - every call of a method the flow added; a method added with
 *    msg.handler "flow" waits for the flow's answer, an input message with
 *    command "methodResult" (FlowMethodCalls).
 */

const { randomUUID } = require("crypto");
const { AttributeIds, DataType, StatusCodes } = require("node-opcua");
const { serializeExtensionObject } = require("./opcua-utils");
const { buildVariant } = require("./opcua-variant");

const DEFAULT_METHOD_TIMEOUT_MS = 10000;

/** A Variant's value in a form a flow (and JSON) can use. */
function plainValue(variant) {
  const value = variant ? variant.value : undefined;
  if (value === null || value === undefined) return value;
  const plain = (v) =>
    v && typeof v === "object" && v.schema ? serializeExtensionObject(v) : v;
  // Typed arrays (Float64Array, ...) do not survive JSON as arrays.
  if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) {
    return Array.from(value);
  }
  if (Array.isArray(value)) return value.map(plain);
  return plain(value);
}

/** Who did it: the session's user ("anonymous" or a name) and client. */
function caller(context) {
  let user = null;
  let client = null;
  try {
    if (context && context.session) user = context.getUserName();
  } catch (_) {
    /* no identity token */
  }
  try {
    client = (context && context.clientApplicationUri) || null;
  } catch (_) {
    /* no client certificate */
  }
  return { user, client };
}

/**
 * Reports each Write a client made to a Value of the namespace, after the
 * server accepted it. Every Write of the server, the batched fast path
 * included, goes through engine.write(), so this is the one place to
 * see them. A failing report never fails the client's Write.
 */
function watchWrites(engine, namespaceIndex, onWrite) {
  const write = engine.write.bind(engine);
  engine.write = async (context, nodesToWrite) => {
    const results = await write(context, nodesToWrite);
    try {
      nodesToWrite.forEach((writeValue, i) => {
        if (writeValue.attributeId !== AttributeIds.Value) return;
        if (writeValue.nodeId.namespace !== namespaceIndex) return;
        const status = results[i];
        if (!status || status.isNotGood()) return;
        const node = engine.addressSpace.findNode(writeValue.nodeId);
        // For an index range node-opcua has put the whole new array here.
        const variant = writeValue.value && writeValue.value.value;
        onWrite({
          topic: "write",
          nodeId: writeValue.nodeId.toString(),
          browseName: node ? node.browseName.name : null,
          payload: plainValue(variant),
          dataType: variant ? DataType[variant.dataType] : null,
          ...(writeValue.indexRange && !writeValue.indexRange.isEmpty()
            ? { indexRange: writeValue.indexRange.toString() }
            : {}),
          sourceTimestamp: writeValue.value.sourceTimestamp || new Date(),
          ...caller(context),
        });
      });
    } catch (_) {
      /* the Write itself succeeded */
    }
    return results;
  };
}

/** A StatusCode from a name ("BadInvalidArgument") or a number. */
function toStatusCode(value) {
  if (value === undefined || value === null || value === "") {
    return StatusCodes.Good;
  }
  if (typeof value === "object" && typeof value.isGood === "function") {
    return value;
  }
  const found =
    typeof value === "number"
      ? Object.values(StatusCodes).find((s) => s && s.value === value)
      : StatusCodes[String(value)];
  if (!found) throw new Error(`Unknown status code ${JSON.stringify(value)}`);
  return found;
}

/**
 * Method calls answered by the flow. handler() makes the method handler
 * for node-opcua; each call goes out as a message with a callId and waits
 * for answer() with the same callId, or answers BadTimeout.
 */
class FlowMethodCalls {
  constructor({ send, warn, timeoutMs = DEFAULT_METHOD_TIMEOUT_MS }) {
    this.send = send;
    this.warn = warn || (() => {});
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
  }

  /**
   * @param {object} method { nodeId, methodName, inputArguments,
   *   outputArguments } as declared by addMethod
   * @param {boolean} waitForFlow true: the flow answers; false: `fallback`
   *   answers and the flow is only told
   * @param {Function} fallback (inputArguments, context) => result
   */
  handler(method, waitForFlow, fallback) {
    // node-opcua binds method handlers by arity: keep two parameters.
    return async (inputArguments, context) => {
      const message = this._callMessage(method, inputArguments, context);
      if (!waitForFlow) {
        const result = await fallback(inputArguments, context);
        // Only a report: it must not change the client's answer.
        try {
          this.send({ ...message, statusCode: result.statusCode.name });
        } catch (error) {
          this.warn(`Method ${method.methodName}: ${error.message}`);
        }
        return result;
      }
      return new Promise((resolve) => {
        const callId = randomUUID();
        const timer = setTimeout(() => {
          this.pending.delete(callId);
          this.warn(
            `Method ${method.methodName}: no "methodResult" for call ${callId} ` +
              `within ${this.timeoutMs} ms, answered BadTimeout`,
          );
          resolve({ statusCode: StatusCodes.BadTimeout });
        }, this.timeoutMs);
        this.pending.set(callId, { method, resolve, timer });
        // command preset: the flow sets msg.payload to the output values
        // and sends the message back to the server node.
        try {
          this.send({ ...message, callId, command: "methodResult" });
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(callId);
          this.warn(`Method ${method.methodName}: ${error.message}`);
          resolve({ statusCode: StatusCodes.BadInternalError });
        }
      });
    };
  }

  _callMessage(method, inputArguments, context) {
    const values = (inputArguments || []).map(plainValue);
    return {
      topic: "call",
      nodeId: method.nodeId,
      methodName: method.methodName,
      objectId:
        context && context.object ? context.object.nodeId.toString() : null,
      payload: values,
      inputArguments: method.inputArguments.map((arg, i) => ({
        name: arg.name,
        dataType: DataType[arg.dataType],
        value: values[i],
      })),
      ...caller(context),
    };
  }

  /**
   * The flow's answer: msg.callId, msg.payload the output values (an array,
   * or the value itself for one output argument), msg.statusCode optional
   * (a Bad status answers the call with it and no outputs). Throws when the
   * answer cannot be used; the client then gets BadInternalError.
   */
  answer(msg) {
    const entry = this.pending.get(msg.callId);
    if (!entry) {
      throw new Error(
        `No method call ${JSON.stringify(msg.callId)} is waiting: answered ` +
          `already, or timed out after ${this.timeoutMs} ms`,
      );
    }
    this.pending.delete(msg.callId);
    clearTimeout(entry.timer);
    const declared = entry.method.outputArguments;
    try {
      const statusCode = toStatusCode(msg.statusCode);
      if (statusCode.isNotGood()) {
        entry.resolve({ statusCode });
        return { statusCode: statusCode.name };
      }
      // No output arguments: msg.payload does not matter (it may still hold
      // the input values of the call message sent back). One: the value
      // itself or a one-element array. More: an array of exactly as many.
      const values =
        declared.length === 0
          ? []
          : Array.isArray(msg.payload)
            ? msg.payload
            : [msg.payload];
      if (values.length !== declared.length) {
        throw new Error(
          `Method ${entry.method.methodName} has ${declared.length} output ` +
            `argument(s), msg.payload gave ${values.length}`,
        );
      }
      const outputArguments = declared.map((arg, i) => {
        try {
          return buildVariant(values[i], arg.dataType);
        } catch (error) {
          throw new Error(`Output argument ${arg.name}: ${error.message}`);
        }
      });
      entry.resolve({ statusCode: StatusCodes.Good, outputArguments });
      return { statusCode: "Good" };
    } catch (error) {
      entry.resolve({ statusCode: StatusCodes.BadInternalError });
      throw error;
    }
  }

  /** Server shutting down: every waiting call is answered at once. */
  close() {
    for (const { resolve, timer } of this.pending.values()) {
      clearTimeout(timer);
      resolve({ statusCode: StatusCodes.BadShutdown });
    }
    this.pending.clear();
  }
}

module.exports = {
  watchWrites,
  FlowMethodCalls,
  plainValue,
  toStatusCode,
  DEFAULT_METHOD_TIMEOUT_MS,
};
