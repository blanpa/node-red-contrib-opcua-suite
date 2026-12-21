/**
 * OPC UA Client Manager
 * Manages OPC UA client connections with automatic reconnect
 */

const {
  OPCUAClient,
  MessageSecurityMode,
  SecurityPolicy,
  ClientSubscription,
  resolveNodeId,
  Variant,
  VariantArrayType,
  DataType,
  AttributeIds,
  makeBrowsePath,
  coerceNodeId,
  ExtensionObject,
  VariableIds,
  ServerState,
} = require("node-opcua");

// OpaqueStructure is not re-exported by the top-level node-opcua package,
// so we import it from the sub-package directly.
let OpaqueStructure;
try {
  OpaqueStructure = require("node-opcua-extension-object").OpaqueStructure;
} catch (_e) {
  // Fallback: if the sub-package is not available, we use a duck-type check instead.
  OpaqueStructure = null;
}
const EventEmitter = require("events");
const fs = require("fs");
const {
  nodeIdToString,
  serializeExtensionObject,
  terminateWithin,
  requireOpcua,
} = require("./opcua-utils");
const {
  buildVariant,
  resolveDataType,
  looksLikeStructure,
} = require("./opcua-variant");
const { prepareClientCertificate } = require("./pki-lock");
const { RequestGate } = require("./request-gate");
const {
  acquireListener,
  releaseListener,
  reversePort,
} = require("./reverse-connect");
const deadline = require("./message-deadline");
const {
  getCertificateManager,
  ownCertificateFile,
  certificateApplicationUri,
  readCertificateFile,
  trustCertificateFile,
} = require("./opcua-pki");

// Reconnect retry-loop tuning (DEBT-01: owned by the manager, not by node code)
const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;
// Cap for the background reconnect back-off (scheduleReconnect). It never
// gives up, so a long outage settles at one attempt per minute.
const BACKGROUND_RECONNECT_MAX_DELAY_MS = 60000;

// Server_ServerCapabilities_OperationLimits entries the batch operations obey.
// A server answers a request with more operations than these with
// BadTooManyOperations, so readMultiple/writeMultiple split their requests.
const OPERATION_LIMIT_IDS = {
  maxNodesPerRead:
    VariableIds.Server_ServerCapabilities_OperationLimits_MaxNodesPerRead,
  maxNodesPerWrite:
    VariableIds.Server_ServerCapabilities_OperationLimits_MaxNodesPerWrite,
};

// Editor values arrive as strings and an explicit 0 is meaningful, so a
// plain `value || fallback` (which turned "0"/0 into the fallback, or let
// the string "0" through as truthy) is not enough.
function toCount(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

// Marks an OPCUAClient this manager has already torn down, so the several
// teardown paths that can meet on one client (disconnect(), an aborted
// connect attempt, the next connect's cleanup) disconnect it only once.
const DISPOSED = Symbol("opcua-suite.disposed");

function closedError() {
  return new Error("Connection closed");
}

// The connection was switched off by the flow (opcua-client msg.operation
// "disconnect"); msg.error.code tells it from a broken connection.
function switchedOffError() {
  const error = new Error(
    'Connection switched off (msg.operation "disconnect"): send ' +
      'msg.operation "connect" or "reconnect" to switch it on',
  );
  error.code = "SWITCHED_OFF";
  return error;
}

const toDate = (t) => (t instanceof Date ? t : new Date(t));

// What to do when the server certificate fails the check, by status.
const CERTIFICATE_HINTS = [
  [
    /BadCertificateUntrusted/,
    "the server certificate is not trusted yet: trust it in the endpoint dialog (Security → Trusted servers), or add the CA that issued it (Security → Certificate authorities)",
  ],
  [
    /BadCertificate(Issuer)?RevocationUnknown/,
    "the server certificate was issued by a CA whose revocation list (CRL) is missing or outdated: add the CA's current CRL in the endpoint dialog (Security → Certificate authorities)",
  ],
  [
    /BadCertificate(Issuer)?Revoked/,
    "the CA has revoked the server certificate: the server needs a new certificate",
  ],
  [
    /BadCertificateChainIncomplete/,
    "the CA that issued the server certificate is unknown: add it in the endpoint dialog (Security → Certificate authorities)",
  ],
  [
    /BadCertificate(Issuer)?TimeInvalid/,
    "the server certificate (or its CA) has expired or is not valid yet; check the clocks of both machines",
  ],
];

function certificateHint(error) {
  const text = (error && error.message) || "";
  const hit = CERTIFICATE_HINTS.find(([re]) => re.test(text));
  return hit ? hit[1] : null;
}

// Fields of a stored event when the flow names none (as the event node).
const DEFAULT_EVENT_FIELDS = [
  "EventId",
  "EventType",
  "SourceNode",
  "SourceName",
  "Time",
  "ReceiveTime",
  "Message",
  "Severity",
];

/** A timeout or an answer that says the server has too much to do. */
function isCongestion(error) {
  const m = (error && error.message) || "";
  return /timed out after|Transaction has timed out|No answer within|TooBusy|TooManyOperations|BadTimeout|BadRequestTimeout/.test(
    m,
  );
}

class OpcUaClientManager extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.client = null;
    this.session = null;
    this.subscriptions = new Map();
    this.isConnected = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    // How often node-opcua retries inside ONE connect attempt before it
    // fails. A message of an opcua-client node waits for it at most its
    // operation timeout (lib/message-deadline); the connect goes on for the
    // messages after it. The background reconnect (scheduleReconnect) is not
    // bounded by this.
    this.maxReconnectAttempts = toCount(config.maxReconnectAttempts, 10);
    this.reconnectDelay = toCount(config.reconnectDelay, 5000) || 5000;
    this.operationTimeout = config.operationTimeout || 10000; // 10s default
    // Keeps a slow server from being flooded; see lib/request-gate.js.
    this._gate = new RequestGate({ timeoutMs: this.operationTimeout });
    // When the server last answered a request (any answer, also an error
    // status): a request without answer while others are answered means the
    // server is slow, not that the connection is gone.
    this._lastAnswerAt = 0;
    // Single-flight lock for reconnect() — DEBT-01
    this._reconnectPromise = null;
    // Single-flight lock for connect() — issue #17. See connect().
    this._connectPromise = null;
    // Pending wait for node-opcua's own session repair after it restored
    // the secure channel. See _onAfterReconnection().
    this._repairWait = null;
    // One lifecycle per connect…disconnect span. disconnect() aborts it, and
    // every connect attempt, retry loop and reconnect timer started under it
    // stands down instead of reviving a connection nobody owns any more.
    this._lifecycle = new AbortController();
    // Reconnect cool-down: after a reconnect succeeds, a fresh reconnect()
    // call arriving within this window (while already connected) is treated
    // as already satisfied instead of forcing another full teardown+connect.
    // This removes the race where a burst of callers right after recovery
    // each kick off a redundant connect() whose cleanup phase briefly flips
    // isConnected=false under other in-flight operations.
    this._reconnectCooldownMs =
      config.reconnectCooldownMs != null ? config.reconnectCooldownMs : 250;
    this._lastReconnectSuccessAt = null;
    // Tracks whether connect() has ever succeeded, so we can tell an initial
    // connect apart from a reconnect and only fire "session_recreated" on the
    // latter (subscriptions are only stale after a session is replaced).
    this._everConnected = false;
    // Switched off by the flow; see switchOff().
    this._switchedOff = false;
    // For status(): when the last connect succeeded, how many connects
    // replaced an earlier session, and the last error.
    this._connectedAt = null;
    this._reconnects = 0;
    this._lastError = null;
    // An EventEmitter with no "error" listener THROWS the emitted error at the
    // emit() call site. Inside connect()'s catch that silently skipped the
    // scheduleReconnect() below it, and inside the async "after_reconnection"
    // handler it became an unhandled rejection. Consumers that care (the
    // endpoint config node, the pool) still attach their own listener; this
    // one only guarantees emit("error") never throws.
    this.on("error", (error) => {
      this._lastError = {
        message: (error && error.message) || String(error),
        time: new Date(),
      };
    });
  }

  /**
   * Called whenever a brand-new session replaces a previous one during a
   * reconnect. Every ClientSubscription/MonitoredItem created on the old
   * session is now bound to a dead session and would throw "expecting a
   * valid session" on reuse, so we drop the stale handles and let consumer
   * nodes rebuild via the "session_recreated" event.
   */
  _handleSessionReplaced() {
    this.subscriptions.clear();
    this.emit("session_recreated");
  }

  /**
   * Classify whether an error indicates a lost / invalid OPC UA connection
   * (vs. a logic error like an invalid NodeId or a read timeout).
   *
   * The list of known strings was migrated from nodes/opcua-client.js as
   * part of DEBT-01 so every consumer node can decide whether to call
   * reconnect() in its catch blocks.
   *
   * @param {Error|*} err
   * @returns {boolean} true when the error message matches a known
   *                    connection-lost pattern, false otherwise.
   */
  _isConnectionLostError(err) {
    if (!err || !err.message) return false;
    const m = err.message;
    return (
      m === "Session is no longer valid" ||
      m === "Not connected" ||
      m.includes("premature disconnection") ||
      m.includes("Secure Channel Closed") ||
      m.includes("connection may have been rejected") ||
      m.includes("Server end point") ||
      m.includes("socket has been disconnected") ||
      // Transaction aborted because the secure channel is tearing down — seen
      // when the session/channel closes while a request is in flight (e.g. a
      // reconnect storm under load). Treated as connection-lost so the
      // operation is retried rather than failed.
      m.includes("Transaction has been canceled") ||
      m.includes("channel is being closed") ||
      m.includes("BadSessionClosed") ||
      m.includes("BadSessionIdInvalid") ||
      m.includes("BadConnectionClosed") ||
      m.includes("BadSecureChannelClosed") ||
      // node-opcua fails requests that were queued while it repaired the
      // session if the repair is abandoned ("client or session is not
      // usable anymore"); the connection is gone, so retry like the rest.
      m.includes("Failure during reconnection") ||
      // _withTimeout already flips isConnected=false when an operation
      // overruns, so the connection IS considered dead — but the message did
      // not match anything here, so the caller's retry loop skipped the
      // reconnect and failed the message outright. The very next message then
      // reconnected and succeeded, which is exactly the "one lost message per
      // hiccup" pattern. Classify it so the retry loop handles it.
      m.includes("Operation timed out after")
    );
  }

  /**
   * Public reconnect entry point — owns the retry loop, exponential
   * backoff, and single-flight lock. Consumer nodes call this instead
   * of running their own retry logic. (DEBT-01)
   *
   * Concurrent callers share the same in-flight Promise. The internal
   * field is nulled in .finally() so a fresh attempt is allowed once the
   * current one settles.
   *
   * @param {Object} [opts]
   * @param {number} [opts.maxAttempts] default this.maxReconnectAttempts;
   *                                    0 = infinite retry.
   * @param {number} [opts.initialDelay=2000] base backoff in ms.
   * @param {number} [opts.maxDelay=30000]    cap for exponential backoff.
   * @param {AbortSignal} [opts.signal]       optional cancel signal.
   * @param {string} [opts.reason]            label for logging.
   * @returns {Promise<void>} resolves on success, rejects with the last
   *                          attempt's error after maxAttempts exhausted
   *                          or with `new Error("reconnect aborted")` if
   *                          the AbortSignal fires.
   */
  reconnect(opts = {}) {
    if (this._switchedOff) return Promise.reject(switchedOffError());
    if (this._reconnectPromise) return this._reconnectPromise;

    // Cool-down coalescing: if a reconnect just succeeded and the connection
    // is currently healthy, a redundant reconnect() (e.g. from a sibling
    // operation that raced the recovery) is a no-op. We only reach a forced
    // reconnect when callers genuinely lost the connection, which flips
    // isConnected=false (see _ensureConnected / _withTimeout / chaos), so a
    // true=isConnected here means recovery already happened.
    if (
      this._reconnectCooldownMs > 0 &&
      this.isConnected &&
      this._lastReconnectSuccessAt !== null &&
      Date.now() - this._lastReconnectSuccessAt < this._reconnectCooldownMs
    ) {
      return Promise.resolve();
    }

    // Only an explicit opts.maxAttempts of 0 means "retry forever". The
    // default comes from maxReconnectAttempts, where 0 means "no retries
    // inside a connect" — it must not turn every node's reconnect() into an
    // endless loop, so it counts as a single attempt here.
    const maxAttempts =
      opts.maxAttempts !== undefined
        ? opts.maxAttempts
        : Math.max(1, this.maxReconnectAttempts);
    const initialDelay = opts.initialDelay || RECONNECT_BASE_DELAY_MS;
    const maxDelay = opts.maxDelay || RECONNECT_MAX_DELAY_MS;
    const signal = opts.signal;

    const infinite = maxAttempts === 0;

    const life = this._lifecycle.signal;
    const signals = signal ? [signal, life] : [life];
    const aborted = () => signals.some((s) => s.aborted);

    const run = async () => {
      this.emit("reconnecting", { reason: opts.reason });
      // Force the existing connect() path to fully reinitialise the client
      this.isConnected = false;
      this.reconnectAttempts = 0;

      let lastError = null;
      let attempt = 0;

      while (infinite || attempt < maxAttempts) {
        if (aborted()) {
          throw new Error("reconnect aborted");
        }
        attempt++;
        try {
          await this.connect();
          this.emit("reconnected", { attempt, reason: opts.reason });
          return;
        } catch (err) {
          // disconnect() ended this lifecycle: stop instead of retrying.
          if (life.aborted) throw new Error("reconnect aborted");
          lastError = err;
          if (!infinite && attempt >= maxAttempts) break;
          const delay = Math.min(initialDelay * attempt, maxDelay);
          await new Promise((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(t);
              for (const s of signals) s.removeEventListener("abort", onAbort);
              reject(new Error("reconnect aborted"));
            };
            const t = setTimeout(() => {
              for (const s of signals) s.removeEventListener("abort", onAbort);
              resolve();
            }, delay);
            if (aborted()) {
              onAbort();
            } else {
              for (const s of signals) {
                s.addEventListener("abort", onAbort, { once: true });
              }
            }
          });
        }
      }

      this.emit("reconnect_failed", {
        attempts: attempt,
        reason: opts.reason,
        error: lastError,
      });
      throw lastError || new Error("reconnect failed");
    };

    this._reconnectPromise = run()
      .then((v) => {
        this._lastReconnectSuccessAt = Date.now();
        return v;
      })
      .finally(() => {
        this._reconnectPromise = null;
      });
    return this._reconnectPromise;
  }

  /**
   * Wrap a promise with a timeout. If the promise does not settle within the
   * given milliseconds the returned promise rejects. If the server has not
   * answered anything else since either, the connection is marked as dead so
   * the next message triggers a fresh reconnect (a session that hangs, e.g.
   * a Siemens S7 after its session timeout). If it did answer other requests
   * meanwhile it is only slow: the connection is kept, since replacing the
   * session is the most expensive thing to ask of an overloaded server.
   */
  _withTimeout(promise, ms, label) {
    if (!ms || ms <= 0) return promise;
    const sentAt = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._lastAnswerAt >= sentAt) {
          const error = new Error(
            `No answer within ${ms}ms: ${label} (the server is overloaded; ` +
              "the connection is kept)",
          );
          error.code = "SERVER_SLOW";
          reject(error);
          return;
        }
        this.isConnected = false;
        reject(new Error(`Operation timed out after ${ms}ms: ${label}`));
      }, ms);
      promise.then(
        (val) => {
          clearTimeout(timer);
          this._lastAnswerAt = Date.now();
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          if (!this._isConnectionLostError(err)) {
            this._lastAnswerAt = Date.now();
          }
          reject(err);
        },
      );
    });
  }

  /**
   * Sends one request on the session: waits for its turn at the gate, then
   * runs `start()` within what is left of the operation timeout. The first
   * request of a message handled under withDeadline() (lib/message-deadline)
   * also stays within what is left of the message's time, so time spent
   * waiting for a connection or on a retry is not added on top. Later
   * requests of the same operation (browse continuation, chunks) get the
   * full operation timeout each, as before.
   */
  async _request(label, start) {
    const message = deadline.current();
    const first = !!message && !message.sent;
    const enteredAt = Date.now();
    const left = first ? message.deadline - enteredAt : Infinity;
    if (left <= 0) {
      throw new Error(
        `${label} not sent: the message's ${message.ms}ms were used up ` +
          "waiting for the connection",
      );
    }
    await this._gate.enter(label, Math.min(this._gate.waitBudget, left / 2));
    if (first) message.sent = true;
    const sentAt = Date.now();
    let congested = false;
    try {
      return await this._withTimeout(
        start(),
        Math.max(
          1,
          Math.min(
            this.operationTimeout - (sentAt - enteredAt),
            first ? message.deadline - sentAt : Infinity,
          ),
        ),
        label,
      );
    } catch (error) {
      congested = isCongestion(error);
      throw error;
    } finally {
      this._gate.leave(Date.now() - sentAt, congested);
    }
  }

  /**
   * Public connect entry point with a single-flight lock.
   *
   * Every consumer node calls connect() on the SHARED manager when its flow
   * is deployed (opcua-client autoConnect, and the lazy `if (!isConnected)
   * await connect()` in browser/method/event/browse-client). Without a lock
   * those calls all pass the `isConnected` check in the same tick and each
   * builds its own OPCUAClient + session; only the last assignment survives
   * in this.client/this.session, so every earlier session is orphaned —
   * still open on the server, kept alive by `keepSessionAlive`, and invisible
   * to disconnect(). Each redeploy leaked another round until the server hit
   * its session limit and answered "connection was rejected by the server"
   * (issue #17).
   *
   * Concurrent callers now share one in-flight attempt; the field is nulled
   * in .finally() so a later call can start a fresh one.
   */
  connect() {
    if (this._switchedOff) return Promise.reject(switchedOffError());
    if (this.isConnected) return Promise.resolve();
    if (this._connectPromise) return this._connectPromise;

    this._connectPromise = this._doConnect().finally(() => {
      this._connectPromise = null;
    });
    return this._connectPromise;
  }

  async _doConnect() {
    const life = this._lifecycle.signal;

    // Clean up previous client to avoid orphaned event handlers
    // that could interfere with the new connection's state.
    if (this.client) {
      const previous = this.client;
      previous.removeAllListeners();
      if (this.session) {
        try {
          await this.session.close();
        } catch (_) {
          /* ignore */
        }
      }
      await this._disposeClient(previous);
      if (this.client === previous) {
        this.client = null;
        this.session = null;
      }
    }

    let client = null;
    let session = null;
    try {
      if (life.aborted) throw closedError();

      let securityMode = MessageSecurityMode.None;
      if (
        this.config.securityMode &&
        typeof this.config.securityMode === "string"
      ) {
        securityMode =
          MessageSecurityMode[this.config.securityMode] ||
          MessageSecurityMode.None;
      }

      let securityPolicy = SecurityPolicy.None;
      if (
        this.config.securityPolicy &&
        typeof this.config.securityPolicy === "string"
      ) {
        securityPolicy =
          SecurityPolicy[this.config.securityPolicy] || SecurityPolicy.None;
      }

      const clientOptions = {
        ...this._ownIdentityOptions(),
        connectionStrategy: this._connectionStrategy(),
        keepSessionAlive: true,
        requestedSessionTimeout: 60000,
        securityMode,
        securityPolicy,
        endpointMustExist: false,
        // Sent as the RequestHeader timeoutHint (OPC 10000-4, 7.33): the
        // server may drop a request the client no longer waits for. node-opcua
        // sends 15 s by default, so a server kept working on requests this
        // client had given up on after its 10 s operation timeout. One second
        // more than that, so the client's own timeout (which tells a slow
        // server from a dead connection) still fires first.
        defaultTransactionTimeout: this.operationTimeout + 1000,
      };

      if (
        this.config.caCertificateFile &&
        fs.existsSync(this.config.caCertificateFile)
      ) {
        // node-opcua expects DER; the file may be PEM as well.
        try {
          clientOptions.serverCertificate = readCertificateFile(
            this.config.caCertificateFile,
          ).raw;
        } catch (error) {
          throw new Error(
            `Cannot read the server certificate ${this.config.caCertificateFile}: ${error.message}`,
          );
        }
      }

      // A server certificate configured on the endpoint is trusted.
      if (
        clientOptions.clientCertificateManager &&
        clientOptions.serverCertificate
      ) {
        await trustCertificateFile(
          clientOptions.clientCertificateManager,
          this.config.caCertificateFile,
        );
      }

      client = OPCUAClient.create(clientOptions);
      this.client = client;

      this.client.on("backoff", (retry, delay) => {
        this.emit("backoff", { retry, delay });
      });

      this.client.on("start_reconnection", () => {
        this.emit("reconnecting");
      });

      this.client.on("connection_lost", () => {
        this.isConnected = false;
        this.emit("disconnected");
      });

      this.client.on("after_reconnection", () => {
        this._onAfterReconnection(client).catch((error) => {
          this.emit("error", error);
        });
      });

      this.client.on("connection_failed", () => {
        this.isConnected = false;
        this.emit("disconnected");
        this.scheduleReconnect();
      });

      await prepareClientCertificate(client);
      if (life.aborted) throw closedError();
      const port = reversePort(this.config.reverseConnectPort);
      if (port) {
        // Reverse Connect: wait for the server to dial in (the client never
        // dials it, so a secured channel needs its certificate up front).
        if (
          securityMode !== MessageSecurityMode.None &&
          !clientOptions.serverCertificate
        ) {
          throw new Error(
            "Reverse Connect with security needs the server certificate: upload it in the endpoint dialog (Security → Server certificate)",
          );
        }
        // The listener is held from the first connect until disconnect(),
        // reconnections included.
        if (!this._reverseListener) {
          const listener = await acquireListener(port);
          if (life.aborted) {
            await releaseListener(port);
            throw closedError();
          }
          this._reverseListener = listener;
          this._reversePort = port;
        }
        const serverUri = this.config.reverseServerUri;
        await client.connectReverse(
          this._reverseListener,
          serverUri ? { serverUri } : undefined,
        );
      } else {
        await client.connect(this.config.endpointUrl);
      }
      if (life.aborted) throw closedError();

      // Build user identity based on available credentials
      const userIdentity = this._buildUserIdentity();
      try {
        session = await client.createSession(userIdentity);
      } catch (sessionError) {
        // The secure channel is up but the session was refused (bad
        // credentials, session limit reached, ...). Tear the channel down
        // here — otherwise it stays open on the server until the socket
        // times out and counts against maxConnectionsPerEndpoint.
        await this._disposeClient(client);
        if (this.client === client) this.client = null;
        throw sessionError;
      }
      if (life.aborted) throw closedError();
      this.session = session;

      this.isConnected = true;
      this.reconnectAttempts = 0;
      const wasReconnect = this._everConnected;
      this._everConnected = true;
      this._connectedAt = new Date();
      if (wasReconnect) this._reconnects++;
      this.emit("connected");
      // A full connect() during a reconnect (public reconnect() / operation
      // retry loop / scheduleReconnect) also stands up a fresh session, so
      // any subscriptions from the previous one are dead — replay them.
      if (wasReconnect) this._handleSessionReplaced();
    } catch (error) {
      if (life.aborted) {
        // disconnect() ran while this attempt was in flight. Release what
        // it opened and stay quiet: no "error" for the nodes being closed,
        // and above all no scheduleReconnect() that would reconnect later
        // and leave a session open that no node owns any more.
        if (session) {
          try {
            await session.close();
          } catch (_) {
            /* ignore */
          }
        }
        await this._disposeClient(client);
        if (this.client === client) {
          this.client = null;
          this.session = null;
        }
        throw closedError();
      }
      const hint = this.config.pkiFolder && certificateHint(error);
      if (hint) error.message += ` — ${hint}`;
      this.emit("error", error);
      this.scheduleReconnect();
      throw error;
    }
  }

  /**
   * Disconnects `client` once, however many teardown paths reach it.
   * Disconnecting also aborts a client.connect() still retrying an
   * unreachable endpoint, which then rejects at once.
   */
  async _disposeClient(client) {
    if (!client || client[DISPOSED]) return;
    client[DISPOSED] = true;
    client.removeAllListeners();
    try {
      await client.disconnect();
    } catch (_) {
      /* ignore – best effort cleanup */
    }
  }

  /**
   * Runs after node-opcua has re-established the secure channel on its own
   * (server restart, network drop). node-opcua emits "after_reconnection"
   * BEFORE it repairs the session: it then re-activates the existing
   * session, or creates a replacement and transfers/recreates every
   * subscription onto it, retrying every 2 s until that succeeds. The
   * ClientSession and ClientSubscription objects survive the repair, so
   * consumer handles stay valid and no "session_recreated" is needed.
   *
   * This used to create a second session here and close the one node-opcua
   * was repairing. The repair then failed forever ("session has no
   * userIdentityInfo"), the replayed subscribes landed on a session that was
   * itself mid-reconnect ("Session is no longer valid"), and subscriptions
   * stayed dead while the status showed "connected".
   *
   * Only when the repair ends with the session closed do we fall back to a
   * full connect(), which stands up a fresh client + session and fires
   * "session_recreated" so consumers rebuild.
   */
  async _onAfterReconnection(client) {
    // Single-flight: a flapping link fires after_reconnection repeatedly;
    // the waiter already running covers the newer repair too.
    if (this._repairWait) return;
    const session = this.session;
    const stale = () => this.client !== client || this.session !== session;

    if (session) {
      this._repairWait = this._waitForSessionRepair(session, stale);
      try {
        await this._repairWait;
      } finally {
        this._repairWait = null;
      }
    }
    // A full connect()/disconnect() replaced or dropped this client while
    // we waited; it owns the state now.
    if (stale()) return;

    const closed =
      !session ||
      (typeof session.hasBeenClosed === "function"
        ? session.hasBeenClosed()
        : session.hasBeenClosed);
    if (closed) {
      this.isConnected = false;
      try {
        await this.connect();
      } catch (_) {
        /* _doConnect already emitted "error" and scheduled a retry */
      }
      return;
    }

    this.isConnected = true;
    this.reconnectAttempts = 0;
    this.emit("connected");
  }

  /**
   * Resolves once node-opcua has stopped repairing `session` (successfully
   * or by closing it), or as soon as `isStale()` reports that the manager
   * moved on to another client/session. node-opcua exposes no single
   * "repair finished" event for both outcomes, so poll isReconnecting.
   */
  _waitForSessionRepair(session, isStale) {
    return new Promise((resolve) => {
      const check = () => {
        if (isStale() || !session.isReconnecting) {
          clearInterval(timer);
          resolve();
        }
      };
      const timer = setInterval(check, 100);
      if (timer.unref) timer.unref();
      check();
    });
  }

  async disconnect() {
    // End the lifecycle first: every connect attempt, retry loop and timer
    // still running belongs to it and must not bring the connection back.
    this._lifecycle.abort();
    this._lifecycle = new AbortController();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // A redeploy can land while connect() is still in flight. Waiting it out
    // took up to ~40 s with the defaults (node-opcua retries an unreachable
    // endpoint maxReconnectAttempts times inside client.connect()), far past
    // Node-RED's 15 s close timeout. Disconnecting the in-flight client
    // aborts that at once; the attempt then sees the aborted lifecycle and
    // releases whatever it had opened itself.
    if (this._connectPromise) {
      await this._disposeClient(this.client);
      try {
        await this._connectPromise;
      } catch (_) {
        /* ignore – we are shutting down anyway */
      }
    }

    // Offline, node-opcua holds subscription/session requests until the
    // channel is back — terminate() would block the close indefinitely.
    // Disconnecting the client first cancels its reconnection and makes the
    // teardown below settle at once; there is no server to tell anyway.
    const offline =
      !this.isConnected || (this.session && this.session.isReconnecting);
    if (offline && this.client) await this._disposeClient(this.client);

    await terminateWithin([...this.subscriptions.values()]);
    this.subscriptions.clear();

    if (this.session) {
      try {
        await this.session.close();
      } catch (e) {
        /* ignore */
      }
      this.session = null;
    }

    if (this.client) {
      await this._disposeClient(this.client);
      this.client = null;
    }

    if (this._reverseListener) {
      const port = this._reversePort;
      this._reverseListener = null;
      this._reversePort = null;
      await releaseListener(port);
    }

    this.isConnected = false;
    this.emit("disconnected");
  }

  /**
   * Switched off by the flow (opcua-client msg.operation "disconnect"). The
   * connection is closed and stays down, without background reconnect,
   * until switchOn() or restart(): connect() and reconnect() refuse with
   * code SWITCHED_OFF meanwhile, so no operation of any node on the endpoint
   * brings it back by the way. A new deploy of the endpoint starts a new
   * manager, which connects again.
   */
  get switchedOff() {
    return this._switchedOff;
  }

  async switchOff() {
    this._switchedOff = true;
    await this.disconnect();
    this.emit("switched_off");
  }

  /**
   * State of the connection (opcua-client msg.operation "status"). Never
   * connects; when connected it reads the server's ServerState and
   * CurrentTime, and a server that does not answer leaves them null.
   */
  async status() {
    let state = "disconnected";
    if (this._switchedOff) state = "switched off";
    else if (this.isConnected) state = "connected";
    else if (
      this._connectPromise ||
      this._reconnectPromise ||
      this.reconnectTimer
    ) {
      state = "connecting";
    }
    const info = {
      state,
      endpointUrl: this.config.endpointUrl,
      securityMode: this.config.securityMode || "None",
      securityPolicy: this.config.securityPolicy || "None",
      sessionId:
        this.isConnected && this.session && this.session.sessionId
          ? this.session.sessionId.toString()
          : null,
      connectedAt: this._connectedAt,
      reconnects: this._reconnects,
      lastError: this._lastError,
      server: null,
      requests: {
        inFlight: this._gate.inFlight,
        waiting: this._gate.queue.length,
        limit: Math.floor(this._gate.limit),
        latencyMs:
          this._gate.latency === null ? null : Math.round(this._gate.latency),
      },
    };
    if (state === "connected") {
      try {
        const [serverState, currentTime] = await this._request("status", () =>
          this.session.read([
            {
              nodeId: VariableIds.Server_ServerStatus_State,
              attributeId: AttributeIds.Value,
            },
            {
              nodeId: VariableIds.Server_ServerStatus_CurrentTime,
              attributeId: AttributeIds.Value,
            },
          ]),
        );
        info.server = {
          state: ServerState[serverState.value.value] || null,
          currentTime: currentTime.value.value || null,
        };
      } catch (_) {
        /* server stays null: no answer */
      }
    }
    return info;
  }

  /** Allows connecting again and connects (msg.operation "connect"). */
  switchOn() {
    this._switchedOff = false;
    return this.connect();
  }

  /**
   * Closes the connection and opens a new one (msg.operation "reconnect"),
   * also when it is switched off. The nodes rebuild their subscriptions on
   * the new session ("session_recreated").
   */
  async restart() {
    this._switchedOff = false;
    await this.disconnect();
    return this.connect();
  }

  /**
   * Background reconnect after a failed connect. It never gives up while
   * the manager is in use: it used to stop after maxReconnectAttempts
   * (~8 min with the defaults), and a flow that only subscribes — no input
   * message ever triggers a connect — then stayed disconnected for good
   * once the server came back, until the next redeploy. The delay doubles
   * from reconnectDelay up to one minute. disconnect() ends the lifecycle,
   * which clears the timer and stops the chain.
   */
  scheduleReconnect() {
    if (this.reconnectTimer || this._switchedOff) return;

    this.reconnectAttempts++;
    const delay = this._backgroundReconnectDelay(this.reconnectAttempts);
    const life = this._lifecycle.signal;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (life.aborted) return;
      try {
        await this.connect();
      } catch (e) {
        /* handled by connect */
      }
    }, delay);
  }

  /**
   * node-opcua's retry strategy inside one connect attempt. Its back-off
   * requires maxDelay > initialDelay; with the old fixed initialDelay of
   * 1000 ms a reconnectDelay of 1000 (the editor's minimum) or less failed
   * every connect within milliseconds with "The maximal backoff delay…",
   * even with the server up. initialDelay therefore follows reconnectDelay.
   */
  _connectionStrategy() {
    const maxDelay = Math.max(this.reconnectDelay, 2);
    return {
      initialDelay: Math.min(1000, Math.floor(maxDelay / 2)),
      maxRetry: this.maxReconnectAttempts,
      maxDelay,
    };
  }

  _backgroundReconnectDelay(attempt) {
    const exp = Math.min(attempt - 1, 16);
    return Math.min(
      this.reconnectDelay * 2 ** exp,
      Math.max(BACKGROUND_RECONNECT_MAX_DELAY_MS, this.reconnectDelay),
    );
  }

  // ─── Helpers ───

  _buildUserIdentity() {
    // X509 certificate-based authentication
    if (this.config.userCertificateFile && this.config.userPrivateKeyFile) {
      const certFile = this.config.userCertificateFile;
      const keyFile = this.config.userPrivateKeyFile;
      if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
        return {
          type: 2, // UserTokenType.Certificate
          certificateData: fs.readFileSync(certFile),
          privateKey: fs.readFileSync(keyFile, "utf8"),
        };
      }
    }
    // Username/Password authentication
    if (this.config.userName) {
      return {
        userName: this.config.userName,
        password: this.config.password,
      };
    }
    // Anonymous
    return {};
  }

  _toOpcUaNodeId(nodeId) {
    if (typeof nodeId === "string") {
      return resolveNodeId(nodeId);
    } else if (nodeId && nodeId.namespaceIndex !== undefined) {
      return resolveNodeId(nodeIdToString(nodeId));
    }
    return nodeId;
  }

  _createVariant(value, datatype, arrayType = null) {
    return buildVariant(value, datatype, arrayType);
  }

  /**
   * The DataType of a variable: its DataType NodeId (a structure's own type
   * for a UDT) and the built-in type that encodes it. Cached per session —
   * a variable's DataType does not change while the session lives.
   */
  async _getVariableDataType(opcuaNodeId) {
    if (this._dataTypeCacheSession !== this.session) {
      this._dataTypeCacheSession = this.session;
      this._dataTypeCache = new Map();
    }
    const key = opcuaNodeId.toString();
    const cached = this._dataTypeCache.get(key);
    if (cached) return cached;

    const dataValue = await this._request("readDataType", () =>
      this.session.read({
        nodeId: opcuaNodeId,
        attributeId: AttributeIds.DataType,
      }),
    );
    const dataTypeNodeId = dataValue.value?.value;
    if (!dataValue.statusCode?.isGood?.() || !dataTypeNodeId) {
      throw new Error(
        `Cannot read the DataType of ${key}: ${dataValue.statusCode?.toString()}`,
      );
    }
    const builtIn = await this._request("getBuiltInDataType", () =>
      this.session.getBuiltInDataType(opcuaNodeId),
    );
    const info = { dataTypeNodeId, builtIn };
    this._dataTypeCache.set(key, info);
    return info;
  }

  /**
   * Builds the Variant for writing `value` to a variable.
   *
   * - `ExtensionObject` without a dataTypeNodeId takes the structure type
   *   from the variable's DataType attribute.
   * - In auto mode a plain object (or an array of them) is resolved the same
   *   way, so a UDT can be written without any type configuration.
   */
  async _createWriteVariant(
    opcuaNodeId,
    value,
    datatype,
    dataTypeNodeId,
    arrayType,
  ) {
    const dataType = resolveDataType(datatype);

    if (dataType === DataType.ExtensionObject) {
      if (value instanceof Variant) return value;
      const dtNodeId =
        dataTypeNodeId ||
        (await this._getVariableDataType(opcuaNodeId)).dataTypeNodeId;
      return this._createExtensionObjectVariant(value, dtNodeId, arrayType);
    }

    if (dataType === null && looksLikeStructure(value)) {
      const info = await this._getVariableDataType(opcuaNodeId);
      if (info.builtIn === DataType.ExtensionObject) {
        return this._createExtensionObjectVariant(
          value,
          dataTypeNodeId || info.dataTypeNodeId,
          arrayType,
        );
      }
      // A built-in type given as an object, e.g. LocalizedText {locale, text}
      return buildVariant(value, info.builtIn, arrayType);
    }

    return buildVariant(value, dataType, arrayType);
  }

  // ─── ExtensionObject Helpers ───

  /**
   * Construct an OPC UA ExtensionObject from a plain JSON object.
   * Uses the session's DataType manager to resolve the structured type.
   *
   * @param {string|NodeId} dataTypeNodeId - NodeId of the DataType definition (e.g. "ns=2;i=3003")
   * @param {Object} fields - Plain object with field values, e.g. { temperature: 25.5, unit: "C" }
   * @returns {Promise<ExtensionObject>} The constructed ExtensionObject ready for writing
   */
  async constructExtensionObject(dataTypeNodeId, fields = {}) {
    this._ensureConnected();
    const dtNodeId =
      typeof dataTypeNodeId === "string"
        ? coerceNodeId(dataTypeNodeId)
        : dataTypeNodeId;

    try {
      const extObj = await this._request("constructExtensionObject", () =>
        this.session.constructExtensionObject(dtNodeId, fields),
      );
      return extObj;
    } catch (error) {
      throw new Error(
        `Failed to construct ExtensionObject for DataType ${dtNodeId}: ${error.message}`,
      );
    }
  }

  /**
   * Create a Variant for an ExtensionObject value — or an array of them.
   * Constructs each ExtensionObject from a plain JSON object using the
   * session's type system.
   *
   * @param {Object|Object[]} value - Plain object(s) with field values
   * @param {string|NodeId} dataTypeNodeId - NodeId of the DataType definition
   * @param {string|boolean|null} [arrayType] - "Array" to require an array
   * @returns {Promise<Variant>} A Variant with DataType.ExtensionObject
   */
  async _createExtensionObjectVariant(value, dataTypeNodeId, arrayType = null) {
    if (Array.isArray(value)) {
      // Previously the whole array was handed to constructExtensionObject,
      // which built ONE empty structure from it — the server answered Good
      // and the array was replaced by a single default record.
      const extObjs = await Promise.all(
        value.map((fields) =>
          fields instanceof ExtensionObject
            ? fields
            : this.constructExtensionObject(dataTypeNodeId, fields),
        ),
      );
      return new Variant({
        dataType: DataType.ExtensionObject,
        arrayType: VariantArrayType.Array,
        value: extObjs,
      });
    }
    if (arrayType === "Array" || arrayType === true) {
      throw new Error("Array value expected for an ExtensionObject array");
    }
    const extObj =
      value instanceof ExtensionObject
        ? value
        : await this.constructExtensionObject(dataTypeNodeId, value);
    return new Variant({ dataType: DataType.ExtensionObject, value: extObj });
  }

  /**
   * Serialize a read result value, converting ExtensionObjects to plain JSON.
   * @param {*} value - The raw value from a DataValue
   * @returns {*} Plain JSON-friendly value
   */
  _serializeValue(value) {
    if (value === null || value === undefined) return value;
    // Single ExtensionObject — has a schema property (node-opcua typed ExtensionObject)
    if (typeof value === "object" && value.schema) {
      return serializeExtensionObject(value);
    }
    // OpaqueStructure — check via instanceof when available, otherwise duck-type
    if (
      (OpaqueStructure && value instanceof OpaqueStructure) ||
      (!OpaqueStructure &&
        value.constructor &&
        value.constructor.name === "OpaqueStructure")
    ) {
      return serializeExtensionObject(value);
    }
    // Array of ExtensionObjects
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value[0] &&
      (value[0].schema || value[0] instanceof OpaqueStructure)
    ) {
      return value.map((v) => serializeExtensionObject(v));
    }
    return value;
  }

  /**
   * The server's operation limits ({ maxNodesPerRead, maxNodesPerWrite }),
   * read once per session. A limit the server does not publish, or publishes
   * as 0, is left out: no limit. Only the two values used are read, so the
   * query itself stays within any server's MaxNodesPerRead.
   */
  _getOperationLimits() {
    if (this._limitsSession !== this.session || !this._limitsPromise) {
      this._limitsSession = this.session;
      const keys = Object.keys(OPERATION_LIMIT_IDS);
      this._limitsPromise = this._request("readOperationLimits", () =>
        this.session.read(
          keys.map((key) => ({
            nodeId: resolveNodeId(OPERATION_LIMIT_IDS[key]),
            attributeId: AttributeIds.Value,
          })),
        ),
      ).then(
        (dataValues) => {
          const limits = {};
          keys.forEach((key, i) => {
            const dv = Array.isArray(dataValues) ? dataValues[i] : null;
            const value = dv && dv.value ? Number(dv.value.value) : 0;
            const good = dv && dv.statusCode && dv.statusCode.value === 0;
            if (good && Number.isInteger(value) && value > 0) {
              limits[key] = value;
            }
          });
          return limits;
        },
        (error) => {
          // Not cached: a transient failure must not disable splitting for
          // the rest of the session.
          this._limitsPromise = null;
          throw error;
        },
      );
    }
    return this._limitsPromise;
  }

  /**
   * Sends `items` through `request` in slices of at most `limitName` items
   * (one of OPERATION_LIMIT_IDS), one slice after the other, and returns the
   * concatenated results in the original order.
   */
  async _inChunks(items, limitName, request) {
    if (items.length <= 1) return request(items);
    let limits = {};
    try {
      limits = await this._getOperationLimits();
    } catch (error) {
      // A lost connection fails the operation (and its retry reconnects);
      // anything else only means the limits are unknown: send it whole.
      if (this._isConnectionLostError(error)) throw error;
    }
    const limit = limits[limitName];
    if (!limit || items.length <= limit) return request(items);
    const results = [];
    for (let i = 0; i < items.length; i += limit) {
      const part = await request(items.slice(i, i + limit));
      results.push(...(Array.isArray(part) ? part : [part]));
    }
    return results;
  }

  _ensureConnected() {
    if (!this.isConnected || !this.session) {
      throw new Error("Not connected");
    }
    // Detect sessions that node-opcua has already marked as closed/invalid.
    // hasBeenClosed is a method in node-opcua (not a property).
    const closed =
      typeof this.session.hasBeenClosed === "function"
        ? this.session.hasBeenClosed()
        : this.session.hasBeenClosed;
    if (this.session.isReconnecting || closed) {
      this.isConnected = false;
      throw new Error("Session is no longer valid");
    }
  }

  // ─── Single Read ───

  async read(nodeId) {
    this._ensureConnected();
    try {
      const opcuaNodeId = this._toOpcUaNodeId(nodeId);
      const dataValue = await this._request("read", () =>
        this.session.read({
          nodeId: opcuaNodeId,
          attributeId: AttributeIds.Value,
        }),
      );

      // If Value attribute is invalid (e.g. Object/ObjectType nodes),
      // fall back to reading common attributes instead.
      if (
        dataValue.statusCode.value !== 0 &&
        dataValue.statusCode.name === "BadAttributeIdInvalid"
      ) {
        return await this._readNodeAttributes(opcuaNodeId);
      }

      const rawValue = dataValue.value?.value;
      return {
        value: this._serializeValue(rawValue),
        dataType:
          dataValue.value?.dataType !== undefined
            ? DataType[dataValue.value.dataType]
            : undefined,
        statusCode: dataValue.statusCode.toString(),
        sourceTimestamp: dataValue.sourceTimestamp,
        serverTimestamp: dataValue.serverTimestamp,
      };
    } catch (error) {
      throw new Error(`Error reading: ${error.message}`);
    }
  }

  /**
   * Read common attributes for non-Variable nodes (Objects, ObjectTypes, etc.)
   * Returns nodeClass, browseName, displayName, and description.
   */
  async _readNodeAttributes(opcuaNodeId) {
    const attrs = [
      AttributeIds.NodeClass,
      AttributeIds.BrowseName,
      AttributeIds.DisplayName,
      AttributeIds.Description,
    ];
    const nodesToRead = attrs.map((attributeId) => ({
      nodeId: opcuaNodeId,
      attributeId,
    }));
    const results = await this._request("readNodeAttributes", () =>
      this.session.read(nodesToRead),
    );
    const [nodeClassDv, browseNameDv, displayNameDv, descriptionDv] = results;

    return {
      value: {
        nodeClass: nodeClassDv.value?.value,
        browseName:
          browseNameDv.value?.value?.name ||
          browseNameDv.value?.value?.toString(),
        displayName:
          displayNameDv.value?.value?.text ||
          displayNameDv.value?.value?.toString(),
        description:
          descriptionDv.value?.value?.text ||
          descriptionDv.value?.value?.toString() ||
          null,
      },
      dataType: "Object",
      statusCode: "Good (0x00000000)",
      sourceTimestamp: nodeClassDv.sourceTimestamp,
      serverTimestamp: nodeClassDv.serverTimestamp,
    };
  }

  // ─── Read Attribute (read any attribute) ───

  async readAttribute(nodeId, attributeId) {
    this._ensureConnected();
    try {
      const opcuaNodeId = this._toOpcUaNodeId(nodeId);
      const attrId =
        typeof attributeId === "string"
          ? AttributeIds[attributeId] || AttributeIds.Value
          : attributeId || AttributeIds.Value;

      const dataValue = await this._request("readAttribute", () =>
        this.session.read({
          nodeId: opcuaNodeId,
          attributeId: attrId,
        }),
      );
      return {
        value: this._serializeValue(dataValue.value?.value),
        statusCode: dataValue.statusCode.toString(),
        sourceTimestamp: dataValue.sourceTimestamp,
        serverTimestamp: dataValue.serverTimestamp,
      };
    } catch (error) {
      throw new Error(`Error reading attribute: ${error.message}`);
    }
  }

  // ─── Multiple Read ───

  async readMultiple(nodeIds) {
    this._ensureConnected();
    try {
      const nodesToRead = nodeIds.map((nodeId) => ({
        nodeId: this._toOpcUaNodeId(nodeId),
        attributeId: AttributeIds.Value,
      }));

      const dataValues = await this._inChunks(
        nodesToRead,
        "maxNodesPerRead",
        (chunk) =>
          this._request("readMultiple", () => this.session.read(chunk)),
      );
      const results = Array.isArray(dataValues) ? dataValues : [dataValues];

      // Process results, falling back to attribute read for Object nodes
      const processedResults = await Promise.all(
        results.map(async (dataValue, index) => {
          const nodeIdStr =
            typeof nodeIds[index] === "string"
              ? nodeIds[index]
              : nodeIdToString(nodeIds[index]);

          // Fall back for non-Variable nodes (e.g. Objects)
          if (
            dataValue.statusCode.value !== 0 &&
            dataValue.statusCode.name === "BadAttributeIdInvalid"
          ) {
            const fallback = await this._readNodeAttributes(
              this._toOpcUaNodeId(nodeIds[index]),
            );
            return { ...fallback, nodeId: nodeIdStr };
          }

          return {
            nodeId: nodeIdStr,
            value: this._serializeValue(dataValue.value?.value),
            dataType:
              dataValue.value?.dataType !== undefined
                ? DataType[dataValue.value.dataType]
                : undefined,
            statusCode: dataValue.statusCode.toString(),
            sourceTimestamp: dataValue.sourceTimestamp,
            serverTimestamp: dataValue.serverTimestamp,
          };
        }),
      );

      return processedResults;
    } catch (error) {
      throw new Error(`Error reading multiple values: ${error.message}`);
    }
  }

  // ─── Single Write ───

  async write(
    nodeId,
    value,
    datatype = null,
    dataTypeNodeId = null,
    arrayType = null,
  ) {
    this._ensureConnected();
    try {
      const opcuaNodeId = this._toOpcUaNodeId(nodeId);
      const variant = await this._createWriteVariant(
        opcuaNodeId,
        value,
        datatype,
        dataTypeNodeId,
        arrayType,
      );

      const statusCode = await this._request("write", () =>
        this.session.write({
          nodeId: opcuaNodeId,
          attributeId: AttributeIds.Value,
          value: { value: variant },
        }),
      );

      return { statusCode: statusCode.toString() };
    } catch (error) {
      throw new Error(`Error writing: ${error.message}`);
    }
  }

  // ─── Multiple Write ───

  async writeMultiple(items) {
    this._ensureConnected();
    try {
      // Build write items — some may need async ExtensionObject construction
      const nodesToWrite = await Promise.all(
        items.map(async (item) => {
          const opcuaNodeId = this._toOpcUaNodeId(item.nodeId);
          let variant;
          try {
            variant = await this._createWriteVariant(
              opcuaNodeId,
              item.value,
              item.datatype,
              item.dataTypeNodeId,
              item.arrayType,
            );
          } catch (error) {
            throw new Error(`${opcuaNodeId.toString()}: ${error.message}`);
          }
          return {
            nodeId: opcuaNodeId,
            attributeId: AttributeIds.Value,
            value: { value: variant },
          };
        }),
      );

      const statusCodes = await this._inChunks(
        nodesToWrite,
        "maxNodesPerWrite",
        (chunk) =>
          this._request("writeMultiple", () => this.session.write(chunk)),
      );
      const results = Array.isArray(statusCodes) ? statusCodes : [statusCodes];

      return results.map((statusCode, index) => ({
        nodeId:
          typeof items[index].nodeId === "string"
            ? items[index].nodeId
            : nodeIdToString(items[index].nodeId),
        value: items[index].value,
        statusCode: statusCode.toString(),
      }));
    } catch (error) {
      throw new Error(`Error writing multiple values: ${error.message}`);
    }
  }

  // ─── Method Call ───

  async callMethod(objectId, methodId, inputArguments = []) {
    this._ensureConnected();
    try {
      const opcuaObjectId = this._toOpcUaNodeId(objectId);
      const opcuaMethodId = this._toOpcUaNodeId(methodId);

      // Convert input arguments to Variants if necessary
      // Some may be ExtensionObjects requiring async construction
      const args = await Promise.all(
        inputArguments.map(async (arg, index) => {
          if (arg instanceof Variant) return arg;
          try {
            if (arg && arg.dataType !== undefined && arg.value !== undefined) {
              const dt = resolveDataType(arg.dataType);
              if (dt === DataType.ExtensionObject) {
                if (!arg.dataTypeNodeId) {
                  throw new Error(
                    "ExtensionObject argument needs a dataTypeNodeId",
                  );
                }
                return await this._createExtensionObjectVariant(
                  arg.value,
                  arg.dataTypeNodeId,
                  arg.arrayType,
                );
              }
              return buildVariant(arg.value, dt, arg.arrayType);
            }
            // Auto-detect
            return buildVariant(arg, null);
          } catch (error) {
            throw new Error(`Input argument ${index}: ${error.message}`);
          }
        }),
      );

      const result = await this._request("callMethod", () =>
        this.session.call({
          objectId: opcuaObjectId,
          methodId: opcuaMethodId,
          inputArguments: args,
        }),
      );

      return {
        statusCode: result.statusCode.toString(),
        outputArguments: (result.outputArguments || []).map((arg) => ({
          dataType: DataType[arg.dataType] || arg.dataType,
          value: this._serializeValue(arg.value),
        })),
        inputArgumentResults: result.inputArgumentResults || [],
      };
    } catch (error) {
      throw new Error(`Error calling method: ${error.message}`);
    }
  }

  // ─── History Read ───

  async historyRead(nodeId, startTime, endTime, options = {}) {
    const max = options.maxValues || 1000;
    const { ReadRawModifiedDetails } = require("node-opcua");
    const result = await this._historyRead(
      nodeId,
      new ReadRawModifiedDetails({
        isReadModified: options.isReadModified || false,
        startTime: toDate(startTime),
        endTime: toDate(endTime),
        numValuesPerNode: max,
        returnBounds: options.returnBounds || false,
      }),
      "historyRead",
      max,
    );
    return { ...result, values: result.items, count: result.items.length };
  }

  /**
   * ReadProcessed (OPC 10000-11, 6.4.4): the server computes `aggregate`
   * (a name such as "Average", "Minimum", "Count", "Interpolative", or the
   * NodeId of an AggregateFunction) over intervals of `processingInterval`
   * ms; 0 = one value for the whole range.
   */
  async historyReadProcessed(
    nodeId,
    startTime,
    endTime,
    aggregate,
    processingInterval = 0,
    options = {},
  ) {
    const { ReadProcessedDetails, ObjectIds } = require("node-opcua");
    const known = Object.keys(ObjectIds).find(
      (k) => k.toLowerCase() === `aggregatefunction_${aggregate}`.toLowerCase(),
    );
    let aggregateId;
    if (known) {
      aggregateId = resolveNodeId(`ns=0;i=${ObjectIds[known]}`);
    } else {
      try {
        aggregateId = this._toOpcUaNodeId(aggregate);
      } catch (_e) {
        throw new Error(
          `Unknown aggregate "${aggregate}": use a name such as Average, Minimum, Maximum, Count, Total, Interpolative, or the NodeId of an AggregateFunction`,
        );
      }
    }
    const result = await this._historyRead(
      nodeId,
      new ReadProcessedDetails({
        startTime: toDate(startTime),
        endTime: toDate(endTime),
        processingInterval: Number(processingInterval) || 0,
        aggregateType: [aggregateId],
        aggregateConfiguration: { useServerCapabilitiesDefaults: true },
      }),
      "historyReadProcessed",
      options.maxValues || 100000,
    );
    return { ...result, values: result.items, count: result.items.length };
  }

  /**
   * ReadAtTime (OPC 10000-11, 6.4.5): the values at the given times, in
   * their order; the server interpolates between stored values.
   */
  async historyReadAtTime(nodeId, times, options = {}) {
    const { ReadAtTimeDetails } = require("node-opcua");
    if (!Array.isArray(times) || !times.length) {
      throw new Error("ReadAtTime needs a list of times");
    }
    const result = await this._historyRead(
      nodeId,
      new ReadAtTimeDetails({
        reqTimes: times.map(toDate),
        useSimpleBounds: options.useSimpleBounds !== false,
      }),
      "historyReadAtTime",
      times.length,
    );
    return { ...result, values: result.items, count: result.items.length };
  }

  /**
   * ReadEvents (OPC 10000-11, 6.4.2): the stored events of an event notifier
   * (e.g. the Server object, i=2253) with the given fields, optionally only
   * of one event type and its subtypes.
   */
  async historyReadEvents(nodeId, startTime, endTime, options = {}) {
    const {
      ReadEventDetails,
      constructEventFilter,
      ofType,
    } = require("node-opcua");
    const fields = options.fields || DEFAULT_EVENT_FIELDS;
    const where =
      options.eventType && options.eventType !== "BaseEventType"
        ? ofType(resolveNodeId(options.eventType))
        : undefined;
    const max = options.maxValues || 1000;
    const result = await this._historyRead(
      nodeId,
      new ReadEventDetails({
        startTime: toDate(startTime),
        endTime: toDate(endTime),
        numValuesPerNode: max,
        filter: constructEventFilter(fields, where),
      }),
      "historyReadEvents",
      max,
      fields,
    );
    return { ...result, events: result.items, count: result.items.length };
  }

  /**
   * HistoryRead with continuation points: pages until the server has no more
   * or `max` items are there, then releases an open continuation point.
   * A Bad status is an error that carries the status.
   */
  async _historyRead(nodeId, details, label, max, eventFields = null) {
    this._ensureConnected();
    const { TimestampsToReturn, HistoryReadRequest } = require("node-opcua");
    const opcuaNodeId = this._toOpcUaNodeId(nodeId);
    const nodeIdString =
      typeof nodeId === "string" ? nodeId : nodeIdToString(nodeId);
    const page = (continuationPoint, release = false) =>
      this._request(label, () =>
        this.session.historyRead(
          new HistoryReadRequest({
            historyReadDetails: details,
            timestampsToReturn: TimestampsToReturn.Both,
            releaseContinuationPoints: release,
            nodesToRead: [{ nodeId: opcuaNodeId, continuationPoint }],
          }),
        ),
      );
    const items = [];
    let continuationPoint = null;
    let statusCode;
    try {
      for (;;) {
        const response = await page(continuationPoint);
        const result = response.results[0];
        statusCode = result.statusCode;
        if (statusCode.isNotGood()) {
          const error = new Error(
            `History read of ${nodeIdString} refused: ${statusCode.toString()}`,
          );
          error.result = {
            statusCode: statusCode.toString(),
            nodeId: nodeIdString,
          };
          throw error;
        }
        items.push(...this._historyItems(result.historyData, eventFields));
        continuationPoint =
          result.continuationPoint && result.continuationPoint.length
            ? result.continuationPoint
            : null;
        if (!continuationPoint) break;
        if (items.length >= max) {
          await page(continuationPoint, true).catch(() => {});
          continuationPoint = null;
          break;
        }
      }
    } catch (error) {
      const wrapped = new Error(`Error reading history: ${error.message}`);
      wrapped.result = error.result;
      throw wrapped;
    }
    return {
      nodeId: nodeIdString,
      statusCode: statusCode.toString(),
      items: items.slice(0, max),
    };
  }

  /** Values of HistoryData / HistoryModifiedData, or events of HistoryEvent. */
  _historyItems(data, eventFields) {
    if (!data) return [];
    if (data.events) {
      const names = eventFields || DEFAULT_EVENT_FIELDS;
      return data.events.map((e) => {
        const event = {};
        (e.eventFields || []).forEach((variant, i) => {
          const name = names[i] || `field${i}`;
          const key = name.charAt(0).toLowerCase() + name.slice(1);
          let value = variant ? variant.value : variant;
          if (value && typeof value === "object" && !Buffer.isBuffer(value)) {
            value = value.text !== undefined ? value.text : value.toString();
          }
          event[key] = value;
        });
        return event;
      });
    }
    return (data.dataValues || []).map((dv) => ({
      value: this._serializeValue(dv.value?.value),
      statusCode: dv.statusCode?.toString(),
      sourceTimestamp: dv.sourceTimestamp,
      serverTimestamp: dv.serverTimestamp,
    }));
  }

  /**
   * HistoryUpdate of values (OPC 10000-11, 6.8.2). `values`: list of
   * { value, sourceTimestamp, statusCode? }; `updateType`: "insert" (only new
   * timestamps), "replace" (only existing ones) or "update" (both).
   * Returns the status of every value; a Bad one is an error.
   */
  async historyUpdateData(nodeId, values, updateType = "update", options = {}) {
    const types = requireOpcua("node-opcua-types");
    const { DataValue, StatusCodes } = require("node-opcua");
    const mode = { insert: 1, replace: 2, update: 3 }[
      String(updateType).toLowerCase()
    ];
    if (!mode) {
      throw new Error(
        `Unknown updateType "${updateType}" (insert, replace, update)`,
      );
    }
    if (!Array.isArray(values) || !values.length) {
      throw new Error("History update needs a list of values");
    }
    const opcuaNodeId = this._toOpcUaNodeId(nodeId);
    const dataValues = [];
    for (const v of values) {
      if (!v || v.sourceTimestamp === undefined) {
        throw new Error("Every value needs a sourceTimestamp");
      }
      dataValues.push(
        new DataValue({
          value: await this._createWriteVariant(
            opcuaNodeId,
            v.value,
            options.dataType || null,
            null,
            null,
          ),
          sourceTimestamp: toDate(v.sourceTimestamp),
          statusCode: v.statusCode
            ? StatusCodes[String(v.statusCode).split(" ")[0]]
            : StatusCodes.Good,
        }),
      );
    }
    return this._historyUpdate(
      nodeId,
      new types.UpdateDataDetails({
        nodeId: opcuaNodeId,
        performInsertReplace: mode,
        updateValues: dataValues,
      }),
    );
  }

  /** Deletes stored values between two times, or at the given times. */
  async historyDelete(nodeId, { startTime, endTime, times } = {}) {
    const types = requireOpcua("node-opcua-types");
    const opcuaNodeId = this._toOpcUaNodeId(nodeId);
    const details = Array.isArray(times)
      ? new types.DeleteAtTimeDetails({
          nodeId: opcuaNodeId,
          reqTimes: times.map(toDate),
        })
      : new types.DeleteRawModifiedDetails({
          nodeId: opcuaNodeId,
          isDeleteModified: false,
          startTime: toDate(startTime),
          endTime: toDate(endTime),
        });
    return this._historyUpdate(nodeId, details);
  }

  async _historyUpdate(nodeId, details) {
    this._ensureConnected();
    const { HistoryUpdateRequest } = require("node-opcua");
    const nodeIdString =
      typeof nodeId === "string" ? nodeId : nodeIdToString(nodeId);
    let response;
    try {
      response = await this._request("historyUpdate", () =>
        this.session.performMessageTransaction(
          new HistoryUpdateRequest({ historyUpdateDetails: [details] }),
        ),
      );
    } catch (error) {
      throw new Error(`Error updating history: ${error.message}`);
    }
    const result = response.results[0];
    const operationResults = (result.operationResults || []).map((c) =>
      c.toString(),
    );
    const out = {
      nodeId: nodeIdString,
      statusCode: result.statusCode.toString(),
      operationResults,
    };
    const bad =
      result.statusCode.isNotGood() ||
      operationResults.some((c) => c.startsWith("Bad"));
    if (bad) {
      const error = new Error(
        `History update of ${nodeIdString} refused: ${
          result.statusCode.isNotGood()
            ? out.statusCode
            : operationResults.find((c) => c.startsWith("Bad"))
        }`,
      );
      error.result = out;
      throw error;
    }
    return out;
  }

  // ─── Subscription ───

  async createSubscription(options = {}) {
    this._ensureConnected();
    try {
      const subscription = ClientSubscription.create(this.session, {
        requestedPublishingInterval: options.interval || 1000,
        requestedLifetimeCount: options.lifetimeCount || 100,
        requestedMaxKeepAliveCount: options.maxKeepAliveCount || 10,
        maxNotificationsPerPublish: options.maxNotificationsPerPublish || 100,
        publishingEnabled: true,
        priority: options.priority || 10,
      });

      subscription.on("started", () =>
        this.emit("subscription_started", subscription),
      );
      subscription.on("keepalive", () =>
        this.emit("subscription_keepalive", subscription),
      );
      subscription.on("terminated", () => {
        this.subscriptions.delete(subscription.subscriptionId);
        this.emit("subscription_terminated", subscription);
      });

      this.subscriptions.set(subscription.subscriptionId, subscription);
      return subscription;
    } catch (error) {
      throw new Error(`Error creating subscription: ${error.message}`);
    }
  }

  // ─── Browse ───

  /**
   * Follow a BrowseResult's continuation points until the server has
   * returned all references. Servers with a low per-browse reference
   * limit (e.g. Siemens S7-1500 caps at 100) set a continuationPoint
   * instead of returning everything at once.
   */
  async _resolveContinuationPoints(browseResult) {
    const references = [...(browseResult.references || [])];
    let continuationPoint = browseResult.continuationPoint;
    // Safety cap so a misbehaving server returning the same
    // continuation point forever cannot lock us in a loop.
    let remainingRounds = 1000;
    while (
      continuationPoint &&
      continuationPoint.length > 0 &&
      remainingRounds-- > 0
    ) {
      const nextResult = await this._request("browseNext", () =>
        this.session.browseNext(continuationPoint, false),
      );
      references.push(...(nextResult.references || []));
      continuationPoint = nextResult.continuationPoint;
    }
    return references;
  }

  /**
   * Browse one node's forward references.
   *
   * `referenceTypeId` defaults to "HierarchicalReferences" — the same default
   * node-opcua applies to `session.browse("<nodeId>")` and the same filter the
   * editor tree uses. Passing a BrowseDescription OBJECT (as this method does)
   * bypasses that default and yields `null` = every reference type, which mixed
   * HasTypeDefinition/HasSubtype links into the children of an address-space
   * browse and made recursive browsing walk into the type system.
   *
   * Callers that really want every reference type can pass
   * `{ referenceTypeId: null }`; "References" (the root reference type, with
   * includeSubtypes) is the spec-conform way to say the same thing.
   *
   * @param {string|NodeId} nodeId
   * @param {Object} [options]
   * @param {string|NodeId|null} [options.referenceTypeId="HierarchicalReferences"]
   * @param {boolean} [options.includeSubtypes=true]
   */
  async browse(nodeId, options = {}) {
    this._ensureConnected();
    try {
      const opcuaNodeId = this._toOpcUaNodeId(nodeId);
      const referenceTypeId =
        options.referenceTypeId !== undefined
          ? options.referenceTypeId
          : "HierarchicalReferences";
      const browseResult = await this._request("browse", () =>
        this.session.browse({
          nodeId: opcuaNodeId,
          referenceTypeId,
          includeSubtypes:
            options.includeSubtypes !== undefined
              ? options.includeSubtypes
              : true,
          resultMask: 63,
        }),
      );
      if (
        browseResult.statusCode &&
        typeof browseResult.statusCode.isNotGood === "function" &&
        browseResult.statusCode.isNotGood()
      ) {
        throw new Error(browseResult.statusCode.toString());
      }
      return await this._resolveContinuationPoints(browseResult);
    } catch (error) {
      throw new Error(`Browse error: ${error.message}`);
    }
  }

  // ─── Translate Browse Path ───

  async translateBrowsePath(startNodeId, relativePath) {
    this._ensureConnected();
    try {
      const browsePath = makeBrowsePath(
        this._toOpcUaNodeId(startNodeId),
        relativePath,
      );

      const result = await this._request("translateBrowsePath", () =>
        this.session.translateBrowsePath(browsePath),
      );
      if (
        result.statusCode.isGood() &&
        result.targets &&
        result.targets.length > 0
      ) {
        return {
          statusCode: result.statusCode.toString(),
          targets: result.targets.map((t) => ({
            nodeId: t.targetId.toString(),
            remainingPathIndex: t.remainingPathIndex,
          })),
        };
      }
      return {
        statusCode: result.statusCode.toString(),
        targets: [],
      };
    } catch (error) {
      throw new Error(`Error in TranslateBrowsePath: ${error.message}`);
    }
  }

  // ─── Register / Unregister Nodes ───

  async registerNodes(nodeIds) {
    this._ensureConnected();
    try {
      const opcuaNodeIds = nodeIds.map((n) => this._toOpcUaNodeId(n));
      const result = await this._request("registerNodes", () =>
        this.session.registerNodes(opcuaNodeIds),
      );
      // node-opcua resolves with the NodeId[] itself, not with the
      // RegisterNodesResponse. Reading result.registeredNodeIds always gave
      // an empty list, so the registered aliases never reached the flow.
      const registered = Array.isArray(result)
        ? result
        : (result && result.registeredNodeIds) || [];
      return registered.map((n) => n.toString());
    } catch (error) {
      throw new Error(`Error in RegisterNodes: ${error.message}`);
    }
  }

  async unregisterNodes(nodeIds) {
    this._ensureConnected();
    try {
      const opcuaNodeIds = nodeIds.map((n) => this._toOpcUaNodeId(n));
      await this._request("unregisterNodes", () =>
        this.session.unregisterNodes(opcuaNodeIds),
      );
      return { success: true };
    } catch (error) {
      throw new Error(`Error in UnregisterNodes: ${error.message}`);
    }
  }

  /**
   * How the client presents itself: name, certificate and the ApplicationURI
   * in that certificate. Used for the session and for discovery, so a server
   * sees the same application in both. With a pkiFolder the package's own
   * client PKI (lib/opcua-pki.js) is used: unknown server certificates are
   * rejected there.
   */
  _ownIdentityOptions() {
    const options = {
      applicationName: this.config.applicationName || "Node-RED OPC UA Client",
    };
    if (
      this.config.certificateFile &&
      fs.existsSync(this.config.certificateFile)
    ) {
      options.certificateFile = this.config.certificateFile;
    }
    if (
      this.config.privateKeyFile &&
      fs.existsSync(this.config.privateKeyFile)
    ) {
      options.privateKeyFile = this.config.privateKeyFile;
    }
    if (this.config.pkiFolder) {
      options.clientCertificateManager = getCertificateManager(
        this.config.pkiFolder,
      );
    }
    const applicationUri = certificateApplicationUri(
      options.certificateFile ||
        (this.config.pkiFolder && ownCertificateFile(this.config.pkiFolder)),
    );
    if (applicationUri) options.applicationUri = applicationUri;
    return options;
  }

  // ─── Discovery (GetEndpoints, FindServers, FindServersOnNetwork) ───

  /**
   * Runs `fn(client)` on a short-lived channel without a session, as the
   * discovery services need, and closes it again. Bounded by the operation
   * timeout: a discovery server that does not answer is an error.
   */
  async _discover(url, label, fn) {
    const client = OPCUAClient.create({
      ...this._ownIdentityOptions(),
      endpointMustExist: false,
      connectionStrategy: { maxRetry: 0 },
    });
    await prepareClientCertificate(client);
    // A plain timeout: this channel is not the session's, so its timing out
    // says nothing about the connection (_withTimeout would mark it dead).
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`No answer within ${this.operationTimeout}ms`)),
        this.operationTimeout,
      );
    });
    try {
      return await Promise.race([
        (async () => {
          await client.connect(url || this.config.endpointUrl);
          return fn(client);
        })(),
        timeout,
      ]);
    } catch (error) {
      throw new Error(`Error in ${label}: ${error.message}`);
    } finally {
      clearTimeout(timer);
      // Without the finally a throwing call left the discovery channel open
      // for the lifetime of the process.
      await client.disconnect().catch(() => {});
    }
  }

  async getEndpoints(endpointUrl) {
    const endpoints = await this._discover(endpointUrl, "GetEndpoints", (c) =>
      c.getEndpoints(),
    );
    return endpoints.map((ep) => ({
      endpointUrl: ep.endpointUrl,
      securityMode: MessageSecurityMode[ep.securityMode] || ep.securityMode,
      securityPolicy: ep.securityPolicyUri?.split("#").pop() || "",
      serverCertificate: ep.serverCertificate ? "(present)" : "(none)",
      userIdentityTokens: (ep.userIdentityTokens || []).map((t) => ({
        policyId: t.policyId,
        tokenType: t.tokenType,
      })),
    }));
  }

  /**
   * FindServers (OPC 10000-4, 5.4.2): the servers a discovery server (a LDS,
   * opc.tcp://host:4840) or a server itself knows, with their discovery URLs.
   */
  async findServers(discoveryUrl, { serverUris, localeIds } = {}) {
    const { ApplicationType } = require("node-opcua");
    const servers = await this._discover(discoveryUrl, "FindServers", (c) =>
      c.findServers({ serverUris, localeIds }),
    );
    return servers.map((s) => ({
      applicationUri: s.applicationUri,
      productUri: s.productUri,
      applicationName: s.applicationName?.text || "",
      applicationType: ApplicationType[s.applicationType] || s.applicationType,
      discoveryUrls: s.discoveryUrls || [],
    }));
  }

  /**
   * FindServersOnNetwork (OPC 10000-12): servers an LDS-ME found by
   * multicast in the network, optionally only those with all of
   * `capabilities` (e.g. ["DA", "HD"]).
   */
  async findServersOnNetwork(discoveryUrl, { capabilities } = {}) {
    const servers = await this._discover(
      discoveryUrl,
      "FindServersOnNetwork",
      (c) =>
        c.findServersOnNetwork({
          serverCapabilityFilter: capabilities || [],
        }),
    );
    return servers.map((s) => ({
      recordId: s.recordId,
      serverName: s.serverName,
      discoveryUrl: s.discoveryUrl,
      serverCapabilities: s.serverCapabilities || [],
    }));
  }

  // ─── Expose session for advanced operations ───

  getSession() {
    this._ensureConnected();
    return this.session;
  }
}

module.exports = OpcUaClientManager;
module.exports.switchedOffError = switchedOffError;
