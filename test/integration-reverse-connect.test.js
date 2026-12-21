"use strict";

/**
 * Integration test: Reverse Connect (OPC 10000-6, 7.1.3). The server dials
 * the client's listener; the client never opens a connection to the server.
 */

const { testPort } = require("./helpers/test-port");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { expect } = require("chai");
const {
  OPCUAServer,
  OPCUACertificateManager,
  DataType,
} = require("node-opcua");

const OpcUaClientManager = require("../lib/opcua-client-manager");
const pki = require("../lib/opcua-pki");

const BASE = testPort("integration-reverse-connect");
const LISTEN = BASE; // the client's listener, dialled by the servers
const SERVER_A = BASE + 100; // the servers' own ports, never dialled
const SERVER_B = BASE + 101;

describe("Integration: Reverse Connect", function () {
  this.timeout(60000);

  let tmp;
  const servers = [];
  const managers = [];

  async function startServer(port, uri, extra = {}) {
    const cm = new OPCUACertificateManager({
      rootFolder: path.join(tmp, `server-${port}`),
      automaticallyAcceptUnknownCertificate: true,
    });
    await cm.initialize();
    const server = new OPCUAServer({
      port,
      serverCertificateManager: cm,
      serverInfo: { applicationUri: uri },
      allowAnonymous: true,
      reverseConnect: {
        connections: [{ endpointUrl: `opc.tcp://localhost:${LISTEN}` }],
        reconnectDelay: 500,
        maxReconnectDelay: 1000,
      },
      ...extra,
    });
    await server.initialize();
    server.engine.addressSpace.getOwnNamespace().addVariable({
      organizedBy: server.engine.addressSpace.rootFolder.objects,
      browseName: "Name",
      nodeId: "s=Name",
      dataType: "String",
      value: { dataType: DataType.String, value: uri },
    });
    await server.start();
    servers.push(server);
    return server;
  }

  function manager(extra = {}) {
    const mgr = new OpcUaClientManager({
      endpointUrl: "opc.tcp://unused-with-reverse-connect:4840",
      reverseConnectPort: LISTEN,
      maxReconnectAttempts: 0,
      operationTimeout: 5000,
      ...extra,
    });
    managers.push(mgr);
    return mgr;
  }

  before(async function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-reverse-"));
  });

  afterEach(async function () {
    for (const m of managers.splice(0)) await m.disconnect().catch(() => {});
  });

  after(async function () {
    for (const s of servers) await s.shutdown().catch(() => {});
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reads from a server that dialled in", async function () {
    await startServer(SERVER_A, "urn:test:plc-a");
    const mgr = manager();
    await mgr.connect();
    const r = await mgr.read("ns=1;s=Name");
    expect(r.value).to.equal("urn:test:plc-a");
  });

  it("picks the server by ApplicationUri when several dial the same port", async function () {
    await startServer(SERVER_B, "urn:test:plc-b");
    const a = manager({ reverseServerUri: "urn:test:plc-a" });
    const b = manager({ reverseServerUri: "urn:test:plc-b" });
    await Promise.all([a.connect(), b.connect()]);
    expect((await a.read("ns=1;s=Name")).value).to.equal("urn:test:plc-a");
    expect((await b.read("ns=1;s=Name")).value).to.equal("urn:test:plc-b");
  });

  it("gets the connection back after the server restarted", async function () {
    // node-opcua's own reconnection (maxReconnectAttempts > 0) brings the
    // session back as soon as the server dials in again.
    const mgr = manager({
      reverseServerUri: "urn:test:plc-a",
      maxReconnectAttempts: 10,
      reconnectDelay: 500,
    });
    await mgr.connect();
    // A PLC restart: the server goes away and dials in again when it is back.
    const old = servers.shift();
    await old.shutdown();
    await startServer(SERVER_A, "urn:test:plc-a");
    let value = null;
    for (let i = 0; i < 80 && value === null; i++) {
      await new Promise((r) => setTimeout(r, 250));
      value = await mgr
        .read("ns=1;s=Name")
        .then((r) => r.value)
        .catch(() => null);
    }
    expect(value).to.equal("urn:test:plc-a");
  });

  it("releases the port when the last connection closes", async function () {
    const mgr = manager({ reverseServerUri: "urn:test:plc-a" });
    await mgr.connect();
    await mgr.disconnect();
    // The port is free again: something else can listen on it.
    const net = require("net");
    await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(LISTEN, () => probe.close(resolve));
    });
  });

  it("needs the server certificate for a secured channel", async function () {
    const mgr = manager({
      securityMode: "SignAndEncrypt",
      securityPolicy: "Basic256Sha256",
      pkiFolder: path.join(tmp, "client-pki"),
    });
    const error = await mgr.connect().catch((e) => e);
    expect(error.message).to.match(
      /Reverse Connect with security needs the server certificate/,
    );
  });

  it("connects securely with the server certificate configured", async function () {
    const clientPki = path.join(tmp, "client-pki-2");
    pki.getCertificateManager(clientPki, { adoptFrom: null });
    const certFile = path.join(tmp, "server-a.pem");
    const server = servers.find(
      (x) => x.serverInfo.applicationUri === "urn:test:plc-a",
    );
    fs.writeFileSync(
      certFile,
      `-----BEGIN CERTIFICATE-----\n${server
        .getCertificate()
        .toString("base64")}\n-----END CERTIFICATE-----\n`,
    );
    const mgr = manager({
      securityMode: "SignAndEncrypt",
      securityPolicy: "Basic256Sha256",
      pkiFolder: clientPki,
      caCertificateFile: certFile,
      reverseServerUri: "urn:test:plc-a",
    });
    await mgr.connect();
    expect((await mgr.read("ns=1;s=Name")).value).to.equal("urn:test:plc-a");
  });
});
