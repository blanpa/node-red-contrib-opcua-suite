/**
 * OPC UA Endpoint Configuration Node
 * Manages endpoint configurations and a shared OPC UA connection.
 * All client nodes with the same endpoint share a connection (connection sharing).
 */

const fs = require("fs");
const OpcUaClientManager = require("../lib/opcua-client-manager");
const PooledClientManager = require("../lib/opcua-pool");
const {
  registerCertRoutes,
  getCertsDir,
  permission,
} = require("../lib/cert-store");
const { isValidEndpointUrl } = require("../lib/opcua-utils");
const { reversePort } = require("../lib/reverse-connect");
const {
  clientPkiFolder,
  getClientCertificateManager,
  listServerCertificates,
  trustServerCertificate,
  rejectServerCertificate,
  listAuthorities,
  addAuthority,
  addRevocationList,
  removeAuthority,
  ownCertificateInfo,
  renewOwnCertificate,
  createOwnCertificateRequest,
  installOwnCertificate,
} = require("../lib/client-pki");

/** An uploaded file: base64 of its bytes (PEM or DER) in body.data. */
function uploaded(body) {
  const data = body && body.data;
  if (typeof data !== "string" || !data) {
    const error = new Error("No file (body.data, base64) in the request");
    error.status = 400;
    throw error;
  }
  return Buffer.from(data, "base64");
}

/**
 * Returns the first value that is set, as a number. An empty string, null,
 * undefined or a non-numeric value counts as not set; 0 is a real value.
 */
function firstSet(...values) {
  for (const v of values) {
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

module.exports = function (RED) {
  // ─── Certificate Upload HTTP Endpoint ───
  // Cert directory creation + POST/GET/DELETE route registration are
  // delegated to lib/cert-store so future config nodes (e.g. PubSub) can
  // reuse the same routes under a different prefix.
  registerCertRoutes(RED, "/opcua-endpoint", getCertsDir(RED));

  // ─── Client PKI ───
  // All endpoints share one client PKI in the user directory. Without a
  // user directory (test harnesses) clients keep node-opcua's default PKI.
  const userDir = RED.settings && RED.settings.userDir;
  const pkiFolder = userDir ? clientPkiFolder(userDir) : "";
  const pki = () =>
    getClientCertificateManager(pkiFolder, {
      log: (text) => RED.log && RED.log.info(text),
    });

  if (pkiFolder && RED.httpAdmin) {
    const needsRead = permission(RED, "flows.read");
    const needsWrite = permission(RED, "flows.write");
    const reply = (res, work) =>
      work.then(
        (body) => res.json(body),
        (error) =>
          res.status(error.status || 500).json({ error: error.message }),
      );

    // Trusted and rejected server certificates. A server whose certificate
    // the client does not trust yet shows up under "rejected" after the
    // first connection attempt.
    RED.httpAdmin.get("/opcua-endpoint/server-certs", needsRead, (req, res) =>
      reply(res, listServerCertificates(pki())),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/server-certs/trust",
      needsWrite,
      (req, res) =>
        reply(res, trustServerCertificate(pki(), (req.body || {}).thumbprint)),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/server-certs/reject",
      needsWrite,
      (req, res) =>
        reply(res, rejectServerCertificate(pki(), (req.body || {}).thumbprint)),
    );

    // Certificate authorities (company CAs) and their revocation lists.
    const body = (req) => req.body || {};
    RED.httpAdmin.get("/opcua-endpoint/authorities", needsRead, (req, res) =>
      reply(res, listAuthorities(pki())),
    );
    RED.httpAdmin.post("/opcua-endpoint/authorities", needsWrite, (req, res) =>
      reply(
        res,
        Promise.resolve().then(() =>
          addAuthority(pki(), uploaded(body(req)), {
            trust: body(req).trust !== false,
          }),
        ),
      ),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/authorities/crl",
      needsWrite,
      (req, res) =>
        reply(
          res,
          Promise.resolve().then(() =>
            addRevocationList(pki(), uploaded(body(req))),
          ),
        ),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/authorities/remove",
      needsWrite,
      (req, res) => reply(res, removeAuthority(pki(), body(req).thumbprint)),
    );

    // The client's own certificate: show and download it (servers with a
    // trust list need it), renew it, or replace it by one a CA signed.
    RED.httpAdmin.get("/opcua-endpoint/client-cert", needsRead, (req, res) =>
      reply(
        res,
        Promise.resolve().then(() => {
          pki();
          return ownCertificateInfo(pkiFolder) || {};
        }),
      ),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/client-cert/renew",
      needsWrite,
      (req, res) =>
        reply(
          res,
          renewOwnCertificate(pki(), {
            validityDays: body(req).validityDays,
          }),
        ),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/client-cert/csr",
      needsWrite,
      (req, res) => reply(res, createOwnCertificateRequest(pki())),
    );
    RED.httpAdmin.post(
      "/opcua-endpoint/client-cert/install",
      needsWrite,
      (req, res) =>
        reply(
          res,
          Promise.resolve().then(() =>
            installOwnCertificate(pki(), uploaded(body(req))),
          ),
        ),
    );
  }

  function OpcUaEndpointNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    // Endpoint URL
    node.endpointUrl = config.endpointUrl || "opc.tcp://localhost:4840";
    // Surface a malformed URL at deploy time instead of as an opaque
    // node-opcua connect failure minutes later.
    if (!isValidEndpointUrl(node.endpointUrl)) {
      node.error(
        `Invalid OPC UA endpoint URL "${node.endpointUrl}" — expected the form ` +
          "opc.tcp://host[:port][/path]",
      );
    }

    // Security Settings
    node.securityMode = config.securityMode || "None";
    node.securityPolicy = config.securityPolicy || "None";

    // Transport Certificate Settings
    node.certificateFile = config.certificateFile || "";
    node.privateKeyFile = config.privateKeyFile || "";
    node.caCertificateFile = config.caCertificateFile || "";

    // User Certificate (X509 Token) Settings
    node.userCertificateFile = config.userCertificateFile || "";
    node.userPrivateKeyFile = config.userPrivateKeyFile || "";

    // Optional session pool (opt-in). 1 = single shared session (default,
    // unchanged behaviour); >1 round-robins stateless ops across N sessions.
    node.poolSize = Math.max(1, parseInt(config.poolSize, 10) || 1);

    // Per-operation timeout (ms). The manager has always honoured
    // config.operationTimeout, but nothing passed it in — so the 10s
    // default was unreachable from the editor. A slow batch read on a PLC
    // could exceed it, which marks the connection dead and tears down an
    // otherwise healthy session on the next message.
    node.operationTimeout = Math.max(
      1000,
      parseInt(config.operationTimeout, 10) || 10000,
    );

    // Client PKI shared by every connection to this endpoint, the editor's
    // browse connection included. Set up here, so that copying a previous
    // PKI is logged before any client uses it.
    node.pkiFolder = pkiFolder;
    if (pkiFolder) {
      pki();
      // An expired client certificate is refused by every server with
      // security; say so before it happens.
      const own = ownCertificateInfo(pkiFolder);
      if (own && own.expiresSoon) {
        node.warn(
          own.daysLeft < 0
            ? `The OPC UA client certificate expired on ${own.validTo.slice(0, 10)}: renew it in the endpoint dialog (Security → Client certificate)`
            : `The OPC UA client certificate expires in ${own.daysLeft} days (${own.validTo.slice(0, 10)}): renew it in the endpoint dialog (Security → Client certificate)`,
        );
      }
    }

    // Reverse Connect: the server dials this port (see lib/reverse-connect).
    node.reverseConnectPort = config.reverseConnect
      ? reversePort(config.reverseConnectPort)
      : null;
    node.reverseServerUri = (config.reverseServerUri || "").trim();
    if (config.reverseConnect && !node.reverseConnectPort) {
      node.error(
        `Reverse Connect needs a port between 1 and 65535, not "${config.reverseConnectPort}"`,
      );
    }

    // Connection behaviour. Empty means "not set on the endpoint".
    node.applicationName = config.applicationName || "";
    node.maxReconnectAttempts = config.maxReconnectAttempts;
    node.reconnectDelay = config.reconnectDelay;

    // ─── Shared Connection ───
    node._sharedManager = null;
    node._refCount = 0;
    node._statusCallbacks = new Set();

    node.getCertificateData = function () {
      const data = {};
      if (node.certificateFile && fs.existsSync(node.certificateFile)) {
        data.certificateFile = node.certificateFile;
      }
      if (node.privateKeyFile && fs.existsSync(node.privateKeyFile)) {
        data.privateKeyFile = node.privateKeyFile;
      }
      if (node.caCertificateFile && fs.existsSync(node.caCertificateFile)) {
        data.caCertificateFile = node.caCertificateFile;
      }
      if (node.userCertificateFile && fs.existsSync(node.userCertificateFile)) {
        data.userCertificateFile = node.userCertificateFile;
      }
      if (node.userPrivateKeyFile && fs.existsSync(node.userPrivateKeyFile)) {
        data.userPrivateKeyFile = node.userPrivateKeyFile;
      }
      return data;
    };

    /**
     * Returns the shared ClientManager (creates it on first call).
     * Each client node must call getSharedManager() on start and
     * releaseSharedManager() on close.
     */
    node.getSharedManager = function (clientConfig) {
      node._refCount++;
      node.log(`Connection ref +1 (now ${node._refCount})`);

      if (!node._sharedManager) {
        const certData = node.getCertificateData();
        const managerConfig = {
          pkiFolder,
          endpointUrl: node.endpointUrl,
          userName: node.credentials?.userName || "",
          password: node.credentials?.password || "",
          securityMode: node.securityMode || "None",
          securityPolicy: node.securityPolicy || "None",
          // The endpoint's own setting wins. Flows from older versions set
          // these on the client node instead, so the first node opening the
          // connection still provides them when the endpoint leaves them
          // empty; otherwise the manager's defaults apply.
          applicationName:
            node.applicationName ||
            (clientConfig && clientConfig.applicationName) ||
            "Node-RED OPC UA Client",
          // Normalised by the manager (an explicit 0 is kept).
          maxReconnectAttempts: firstSet(
            node.maxReconnectAttempts,
            clientConfig && clientConfig.maxReconnectAttempts,
          ),
          reconnectDelay: firstSet(
            node.reconnectDelay,
            clientConfig && clientConfig.reconnectDelay,
          ),
          operationTimeout: node.operationTimeout,
          reverseConnectPort: node.reverseConnectPort,
          reverseServerUri: node.reverseServerUri,
          certificateFile: certData.certificateFile || "",
          privateKeyFile: certData.privateKeyFile || "",
          caCertificateFile: certData.caCertificateFile || "",
          userCertificateFile: certData.userCertificateFile || "",
          userPrivateKeyFile: certData.userPrivateKeyFile || "",
        };
        const mgr =
          node.poolSize > 1
            ? new PooledClientManager(managerConfig, node.poolSize)
            : new OpcUaClientManager(managerConfig);
        node._sharedManager = mgr;

        // Propagate status events to all registered client nodes — but only
        // while this manager is the endpoint's current one. A released
        // manager is still shutting down in the background, and its
        // "disconnected" must not reach the nodes of the next deploy.
        const forward = (event) => (arg) => {
          if (node._sharedManager !== mgr) return;
          node._statusCallbacks.forEach((cb) => cb(event, arg));
        };
        for (const event of [
          "connected",
          "disconnected",
          "reconnecting",
          "session_recreated",
          "reconnected",
          "error",
        ]) {
          mgr.on(event, forward(event));
        }

        node.log(
          `Shared connection created for ${node.endpointUrl}` +
            (node.poolSize > 1 ? ` (pool size ${node.poolSize})` : ""),
        );
      }

      return node._sharedManager;
    };

    /**
     * Registers a status callback for a client node.
     */
    node.registerStatusCallback = function (callback) {
      node._statusCallbacks.add(callback);
    };

    node.unregisterStatusCallback = function (callback) {
      node._statusCallbacks.delete(callback);
    };

    /**
     * Releases the shared connection. Disconnects only when the last client closes.
     */
    node.releaseSharedManager = async function () {
      node._refCount = Math.max(0, node._refCount - 1);
      node.log(`Connection ref -1 (now ${node._refCount})`);

      if (node._refCount === 0 && node._sharedManager) {
        node.log(`Last client closed — disconnecting from ${node.endpointUrl}`);
        // Detach before awaiting: if the close outlives Node-RED's timeout,
        // the next deploy's nodes must get a fresh manager, not this one
        // half torn down — and must not have it nulled under them later.
        const mgr = node._sharedManager;
        node._sharedManager = null;
        node._statusCallbacks.clear();
        try {
          await mgr.disconnect();
        } catch (e) {
          /* ignore */
        }
      }
    };

    node.on("close", async function (done) {
      // Force cleanup if endpoint config itself is removed
      const mgr = node._sharedManager;
      node._sharedManager = null;
      node._refCount = 0;
      node._statusCallbacks.clear();
      if (mgr) {
        try {
          await mgr.disconnect();
        } catch (e) {
          /* ignore */
        }
      }
      done();
    });
  }

  RED.nodes.registerType("opcua-endpoint", OpcUaEndpointNode, {
    credentials: {
      userName: { type: "text" },
      password: { type: "password" },
    },
  });
};
