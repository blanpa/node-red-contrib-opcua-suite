/**
 * OPC UA Event Node — Subscribes to OPC UA events (BaseEventType etc.)
 */
const {
  parseNodeId,
  createError,
  terminateWithin,
} = require("../lib/opcua-utils");

// Fields every event message carries: payload key ← select clause.
const EVENT_FIELDS = [
  ["eventId", "EventId"],
  ["eventType", "EventType"],
  ["sourceNode", "SourceNode"],
  ["sourceName", "SourceName"],
  ["time", "Time"],
  ["receiveTime", "ReceiveTime"],
  ["message", "Message"],
  ["severity", "Severity"],
];
// Fields of alarms and conditions, set only on events that have them. The
// ConditionId and EventId are what Acknowledge and Confirm need.
const CONDITION_FIELDS = [
  ["conditionId", "ConditionId"],
  ["conditionName", "ConditionName"],
  ["active", "ActiveState.Id"],
  ["acked", "AckedState.Id"],
  ["confirmed", "ConfirmedState.Id"],
  ["retain", "Retain"],
  ["enabled", "EnabledState.Id"],
  ["shelvingState", "ShelvingState.CurrentState"],
  ["comment", "Comment"],
];
const SELECT_FIELDS = [...EVENT_FIELDS, ...CONDITION_FIELDS].map((f) => f[1]);

// Methods of alarms and conditions (OPC 10000-9), called on the condition.
// The method of the condition itself is used when the server exposes it
// (`name`), else the well-known NodeId on the condition type (`method`):
// some servers implement only one of them (node-opcua's Enable only on the
// condition). The shelving methods sit on the condition's ShelvingState.
// `event`: needs the EventId of the event being answered.
const CONDITION_ACTIONS = {
  acknowledge: { method: "i=9111", name: "Acknowledge", event: true },
  confirm: { method: "i=9113", name: "Confirm", event: true },
  addcomment: { method: "i=9029", name: "AddComment", event: true },
  enable: { method: "i=9027", name: "Enable" },
  disable: { method: "i=9028", name: "Disable" },
  timedshelve: { shelving: "TimedShelve" },
  oneshotshelve: { shelving: "OneShotShelve" },
  unshelve: { shelving: "Unshelve" },
};
const CONDITION_TYPE = "i=2782";
const CONDITION_REFRESH = "i=3875";

function variantValue(variant) {
  if (variant === null || variant === undefined) return variant;
  return variant.value !== undefined ? variant.value : variant;
}

/** Turns the selected event fields into the message payload. */
function eventPayload(fields) {
  const event = {};
  EVENT_FIELDS.forEach(([key], i) => {
    if (fields[i] !== undefined) event[key] = variantValue(fields[i]);
  });
  const offset = EVENT_FIELDS.length;
  const conditionId = variantValue(fields[offset]);
  if (conditionId) {
    CONDITION_FIELDS.forEach(([key], i) => {
      const value = variantValue(fields[offset + i]);
      if (value === null || value === undefined) return;
      // The ConditionId as a NodeId string, the form acknowledge takes;
      // names, the shelving state and the comment as plain text.
      event[key] =
        typeof value === "object" && !Buffer.isBuffer(value)
          ? value.text !== undefined
            ? value.text
            : value.toString()
          : value;
    });
  }
  return event;
}

const ACTIONS = [
  "subscribe",
  "unsubscribe",
  "refresh",
  ...Object.keys(CONDITION_ACTIONS),
];

/**
 * The action of a message: msg.action, else msg.operation. An unknown
 * msg.operation (set by another node upstream) subscribes, as it always did;
 * an unknown msg.action is an error.
 */
function actionOf(msg) {
  if (msg.action) return String(msg.action).toLowerCase();
  const operation = String(msg.operation || "").toLowerCase();
  return ACTIONS.includes(operation) ? operation : "subscribe";
}

module.exports = function (RED) {
  function OpcUaEventNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.sourceNodeId = config.sourceNodeId || "i=2253"; // Server node default
    node.eventType = config.eventType || "BaseEventType";

    let subscription = null;
    let monitoredItem = null;
    // Remembers the active subscription request so it can be replayed after
    // the server drops the session (e.g. a Siemens S7 ~60s session timeout).
    // Without this the node kept a ClientSubscription bound to the dead
    // session and silently stopped delivering events — the same failure
    // opcua-client fixed for issue #15.
    let activeRequest = null;
    let resubscribeInFlight = false;

    // Endpoint config node (for shared connection)
    const endpointConfig = RED.nodes.getNode(config.endpoint);
    if (!endpointConfig || !endpointConfig.getSharedManager) {
      node.status({ fill: "red", shape: "ring", text: "no endpoint" });
      return;
    }

    const clientManager = endpointConfig.getSharedManager({
      applicationName: "Node-RED OPC UA Event",
    });

    // Status callback
    const statusCallback = (event, error) => {
      switch (event) {
        case "connected":
          node.status({ fill: "green", shape: "dot", text: "connected" });
          break;
        case "disconnected":
          node.status({ fill: "red", shape: "ring", text: "disconnected" });
          // Keep the handles: node-opcua repairs them in place once the
          // channel is back. "session_recreated" discards them if the
          // session has to be replaced instead.
          break;
        case "session_recreated":
          monitoredItem = null;
          subscription = null;
          resubscribe();
          break;
        case "reconnecting":
          node.status({ fill: "yellow", shape: "ring", text: "connecting..." });
          break;
        case "switched_off":
          // An opcua-client node sent msg.operation "disconnect".
          node.status({ fill: "grey", shape: "ring", text: "switched off" });
          break;
        case "error":
          // The connection error was previously received and dropped,
          // leaving a red dot with no explanation anywhere.
          node.error(`OPC UA error: ${error ? error.message : "unknown"}`);
          node.status({ fill: "red", shape: "ring", text: "error" });
          break;
      }
    };

    /**
     * Rebuilds the remembered event subscription on the fresh session.
     * Event messages go out via node.send() (not the input handler's
     * scoped send) because they are produced asynchronously, long after
     * the message that started the subscription was acknowledged.
     */
    function resubscribe() {
      if (resubscribeInFlight || !activeRequest) return;
      resubscribeInFlight = true;
      Promise.resolve()
        .then(() => subscribeEvents(activeRequest))
        .then(() => {
          node.status({
            fill: "green",
            shape: "dot",
            text: `events: ${activeRequest.sourceId}`,
          });
        })
        .catch((err) => {
          node.warn(`Re-subscribe after reconnect failed: ${err.message}`);
        })
        .finally(() => {
          resubscribeInFlight = false;
        });
    }
    endpointConfig.registerStatusCallback(statusCallback);

    if (clientManager.isConnected) {
      node.status({ fill: "green", shape: "dot", text: "connected" });
    } else if (clientManager.switchedOff) {
      node.status({ fill: "grey", shape: "ring", text: "switched off" });
    } else {
      node.status({ fill: "yellow", shape: "ring", text: "ready" });
    }

    /**
     * Creates (or recreates) the subscription + event monitored item for
     * `request`. Safe to call repeatedly: any previous monitored item is
     * terminated first.
     */
    async function subscribeEvents(request) {
      const nodeId = parseNodeId(request.sourceId);
      if (!nodeId) throw new Error(`Invalid NodeId: ${request.sourceId}`);

      if (!subscription) {
        subscription = await clientManager.createSubscription({
          interval: request.interval,
          maxNotificationsPerPublish: 100,
        });
      }

      if (monitoredItem) {
        try {
          await monitoredItem.terminate();
        } catch (e) {
          /* stale session */
        }
        monitoredItem = null;
      }

      const {
        AttributeIds,
        ClientMonitoredItem,
        constructEventFilter,
        ofType,
        resolveNodeId,
      } = require("node-opcua");

      // The configured event type was previously read and then thrown
      // away — every event type was delivered regardless of the setting.
      // Translate it into an OfType where-clause. BaseEventType is the
      // root of the hierarchy, so filtering on it would be a no-op.
      let whereClause;
      const eventTypeName = request.eventType || "BaseEventType";
      if (eventTypeName !== "BaseEventType") {
        try {
          whereClause = ofType(resolveNodeId(eventTypeName));
        } catch (e) {
          throw new Error(
            `Unknown event type "${eventTypeName}": ${e.message}`,
          );
        }
      }

      const eventFilter = constructEventFilter(SELECT_FIELDS, whereClause);

      monitoredItem = ClientMonitoredItem.create(
        subscription,
        {
          nodeId: clientManager._toOpcUaNodeId(nodeId),
          attributeId: AttributeIds.EventNotifier,
        },
        {
          samplingInterval: request.interval,
          discardOldest: true,
          queueSize: 100,
          filter: eventFilter,
        },
      );

      monitoredItem.on("changed", (eventFields) => {
        node.send({
          payload: eventPayload(Array.isArray(eventFields) ? eventFields : []),
          topic: request.sourceId,
          operation: "event",
        });
      });

      // Wait until the server has created the item: "subscription active"
      // used to go out before that, and an event raised right after it (an
      // alarm a flow raises in response) was never delivered.
      const item = monitoredItem;
      await clientManager._withTimeout(
        new Promise((resolve, reject) => {
          item.once("initialized", resolve);
          item.once("err", (message) =>
            reject(new Error(`Event subscription refused: ${message}`)),
          );
        }),
        clientManager.operationTimeout,
        "Event subscription",
      );
    }

    /**
     * Calls a method of an alarm (see CONDITION_ACTIONS). The alarm and the
     * EventId of the event being answered come from an event message of this
     * node (its payload passed on as msg.payload) or from msg.conditionId /
     * msg.eventId. msg.comment is the comment of acknowledge, confirm and
     * addcomment; msg.shelvingTime (ms) the duration of timedshelve.
     */
    async function conditionAction(msg, action) {
      const spec = CONDITION_ACTIONS[action];
      const source =
        msg.payload && typeof msg.payload === "object" ? msg.payload : {};
      const conditionId = String(msg.conditionId || source.conditionId || "");
      const eventId = msg.eventId || source.eventId;
      if (!conditionId || !parseNodeId(conditionId)) {
        throw new Error(
          `${action} needs the conditionId of an alarm (msg.payload.conditionId or msg.conditionId)`,
        );
      }
      const target = async (path) => {
        const r = await clientManager.translateBrowsePath(conditionId, path);
        return r.targets && r.targets.length ? r.targets[0].nodeId : null;
      };
      let objectId = conditionId;
      let methodId = spec.method;
      if (spec.name) methodId = (await target(`/${spec.name}`)) || spec.method;
      let args = [];
      if (spec.event) {
        if (!eventId) {
          throw new Error(
            `${action} needs the eventId of the event (msg.payload.eventId or msg.eventId)`,
          );
        }
        args = [
          { dataType: "ByteString", value: eventId },
          { dataType: "LocalizedText", value: String(msg.comment || "") },
        ];
      }
      if (spec.shelving) {
        objectId = await target("/ShelvingState");
        methodId = await target(`/ShelvingState/${spec.shelving}`);
        if (!objectId || !methodId) {
          throw new Error(
            `${action}: the alarm ${conditionId} cannot be shelved (no ShelvingState.${spec.shelving})`,
          );
        }
        if (action === "timedshelve") {
          const ms = Number(msg.shelvingTime);
          if (!Number.isFinite(ms) || ms <= 0) {
            throw new Error("timedshelve needs msg.shelvingTime in ms (> 0)");
          }
          args = [{ dataType: "Double", value: ms }];
        }
      }
      const result = await clientManager.callMethod(objectId, methodId, args);
      if (/^Bad/.test(result.statusCode)) {
        const error = new Error(
          `${action} of ${conditionId} rejected: ${result.statusCode}`,
        );
        error.statusCode = result.statusCode;
        throw error;
      }
      return { conditionId, action, statusCode: result.statusCode };
    }

    /**
     * ConditionRefresh: the server sends the current state of every alarm
     * that is still active or unacknowledged, so a flow started after the
     * alarm came up learns about it.
     */
    async function refreshConditions() {
      if (!subscription) {
        throw new Error("refresh needs an active event subscription");
      }
      const result = await clientManager.callMethod(
        CONDITION_TYPE,
        CONDITION_REFRESH,
        [{ dataType: "UInt32", value: subscription.subscriptionId }],
      );
      if (/^Bad/.test(result.statusCode)) {
        throw new Error(`refresh rejected: ${result.statusCode}`);
      }
      return result.statusCode;
    }

    node.on("input", async function (msg, send, done) {
      const action = actionOf(msg);
      try {
        if (!clientManager.isConnected) await clientManager.connect();

        if (action === "unsubscribe") {
          activeRequest = null;
          if (monitoredItem) {
            await monitoredItem.terminate();
            monitoredItem = null;
          }
          if (subscription) {
            await subscription.terminate();
            subscription = null;
          }
          node.status({ fill: "yellow", shape: "ring", text: "stopped" });
          msg.payload = "Event subscription ended";
          send(msg);
          done();
          return;
        }

        if (CONDITION_ACTIONS[action]) {
          const answered = await conditionAction(msg, action);
          msg.payload = answered;
          msg.statusCode = answered.statusCode;
          send(msg);
          done();
          return;
        }

        if (action === "refresh") {
          msg.statusCode = await refreshConditions();
          msg.payload = "Condition refresh requested";
          send(msg);
          done();
          return;
        }

        if (action !== "subscribe") {
          throw new Error(`Unknown action "${action}" (${ACTIONS.join(", ")})`);
        }

        // Subscribe
        const sourceId = msg.sourceNodeId || msg.topic || node.sourceNodeId;
        const eventTypeStr = msg.eventType || node.eventType;
        if (!parseNodeId(sourceId))
          throw new Error(`Invalid NodeId: ${sourceId}`);

        activeRequest = {
          sourceId,
          eventType: eventTypeStr,
          interval: msg.interval || 500,
        };
        await subscribeEvents(activeRequest);

        node.status({
          fill: "green",
          shape: "dot",
          text: `events: ${sourceId}`,
        });
        msg.payload = `Event subscription active on ${sourceId}`;
        send(msg);
        done();
      } catch (error) {
        // DEBT-01: if the failure looks like a lost connection,
        // delegate recovery to the manager's single-flight reconnect
        // loop so the next message gets a fresh session.
        if (
          clientManager._isConnectionLostError &&
          clientManager._isConnectionLostError(error)
        ) {
          try {
            await clientManager.reconnect({ reason: "session-lost" });
          } catch (e) {
            /* handled by reconnect */
          }
        }
        node.error(`Event error: ${error.message}`);
        node.status({ fill: "red", shape: "ring", text: "error" });
        msg.error = createError(error.message, error);
        send(msg);
        done(error);
      }
    });

    node.on("close", async function (removed, done) {
      // Bounded: offline, node-opcua holds terminate() until reconnect.
      await terminateWithin([monitoredItem, subscription]);
      monitoredItem = null;
      subscription = null;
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

  RED.nodes.registerType("opcua-event", OpcUaEventNode);
};
