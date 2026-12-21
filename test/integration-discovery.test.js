"use strict";

/**
 * Integration test: discovery services (OPC 10000-4, 5.4 and OPC 10000-12)
 * against node-opcua's Local Discovery Server and a plain server.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  OPCUAServer,
  OPCUACertificateManager,
  MessageSecurityMode,
  SecurityPolicy,
} = require("node-opcua");
const { OPCUADiscoveryServer } = require("node-opcua-server-discovery");

const OpcUaClientManager = require("../lib/opcua-client-manager");

const LDS_PORT = testPort("integration-discovery");
const SERVER_PORT = LDS_PORT + 50;
const LDS = `opc.tcp://localhost:${LDS_PORT}`;
const SERVER = `opc.tcp://localhost:${SERVER_PORT}/UA/DiscoveryTest`;

describe("Integration: discovery", function () {
  this.timeout(60000);

  let dir;
  let lds;
  let server;
  let mgr;

  before(async function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-discovery-"));
    const serverCertificateManager = new OPCUACertificateManager({
      rootFolder: path.join(dir, "pki"),
      automaticallyAcceptUnknownCertificate: true,
    });
    await serverCertificateManager.initialize();
    lds = new OPCUADiscoveryServer({
      port: LDS_PORT,
      serverCertificateManager,
    });
    await lds.start();

    server = new OPCUAServer({
      port: SERVER_PORT,
      resourcePath: "/UA/DiscoveryTest",
      securityModes: [MessageSecurityMode.None],
      securityPolicies: [SecurityPolicy.None],
      allowAnonymous: true,
      serverInfo: { applicationUri: "urn:test:discovery-server" },
    });
    await server.start();

    mgr = new OpcUaClientManager({
      endpointUrl: SERVER,
      operationTimeout: 5000,
      maxReconnectAttempts: 0,
    });
  });

  after(async function () {
    if (server) await server.shutdown();
    if (lds) await lds.shutdown();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds the servers a discovery server knows (FindServers)", async function () {
    const servers = await mgr.findServers(LDS);
    expect(servers).to.have.length.of.at.least(1);
    const self = servers.find((s) => s.applicationType === "DiscoveryServer");
    expect(self.discoveryUrls[0]).to.match(/^opc\.tcp:\/\//);
    expect(self.applicationName).to.be.a("string").and.not.empty;
  });

  it("asks the endpoint itself when no discovery URL is given", async function () {
    const servers = await mgr.findServers();
    expect(servers.map((s) => s.applicationUri)).to.include(
      "urn:test:discovery-server",
    );
    expect(servers[0].applicationType).to.equal("Server");
  });

  it("lists the servers on the network of a LDS-ME (FindServersOnNetwork)", async function () {
    const servers = await mgr.findServersOnNetwork(LDS);
    expect(servers).to.be.an("array");
    for (const s of servers) {
      expect(s).to.have.keys(
        "recordId",
        "serverName",
        "discoveryUrl",
        "serverCapabilities",
      );
    }
  });

  it("reports a server without FindServersOnNetwork as an error", async function () {
    const error = await mgr.findServersOnNetwork(SERVER).catch((e) => e);
    expect(error.message).to.match(/^Error in FindServersOnNetwork: /);
    expect(error.message).to.match(/BadServiceUnsupported/);
  });

  it("fails within the operation timeout when nothing answers", async function () {
    const started = Date.now();
    const error = await mgr
      .findServers(`opc.tcp://localhost:${LDS_PORT + 30}`)
      .catch((e) => e);
    expect(error.message).to.match(/^Error in FindServers: /);
    expect(Date.now() - started).to.be.below(7000);
  });
});
