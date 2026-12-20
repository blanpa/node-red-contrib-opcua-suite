"use strict";

/**
 * Integration test: server certificate trust with the package's client PKI
 * (lib/client-pki.js) against a real SignAndEncrypt server.
 *
 * - an unknown server certificate is rejected, not accepted on its own;
 * - it is listed as rejected and can be trusted from there;
 * - a server presenting a different certificate later (a swapped server, or
 *   a man in the middle) is rejected again;
 * - a server certificate configured on the endpoint is trusted;
 * - the client presents the ApplicationURI of its certificate, whatever
 *   application name the connection uses.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { expect } = require("chai");
const {
  OPCUAServer,
  OPCUACertificateManager,
  MessageSecurityMode,
  SecurityPolicy,
} = require("node-opcua");

const OpcUaClientManager = require("../lib/opcua-client-manager");
const pki = require("../lib/client-pki");

const PORT = 49200 + Math.floor(Math.random() * 90);
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/TrustTest`;

describe("Integration: server certificate trust (client PKI)", function () {
  this.timeout(120000);

  let tmp;
  let clientPki;
  let server;
  const managers = [];

  async function startServer(name) {
    const cm = new OPCUACertificateManager({
      rootFolder: path.join(tmp, name),
      automaticallyAcceptUnknownCertificate: true,
    });
    await cm.initialize();
    const s = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/TrustTest",
      serverCertificateManager: cm,
      securityModes: [MessageSecurityMode.SignAndEncrypt],
      securityPolicies: [SecurityPolicy.Basic256Sha256],
      allowAnonymous: true,
    });
    await s.initialize();
    await s.start();
    return s;
  }

  function manager(extra = {}) {
    const mgr = new OpcUaClientManager({
      endpointUrl: ENDPOINT,
      securityMode: "SignAndEncrypt",
      securityPolicy: "Basic256Sha256",
      pkiFolder: clientPki,
      maxReconnectAttempts: 0,
      operationTimeout: 10000,
      ...extra,
    });
    managers.push(mgr);
    return mgr;
  }

  async function connectError(mgr) {
    try {
      await mgr.connect();
    } catch (error) {
      return error;
    } finally {
      await mgr.disconnect();
    }
    return null;
  }

  before(async function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-trust-"));
    clientPki = path.join(tmp, "client-pki");
    // Start from an empty PKI, not a copy of this machine's default one.
    pki.getClientCertificateManager(clientPki, { adoptFrom: null });
    server = await startServer("server-a");
  });

  after(async function () {
    for (const m of managers) await m.disconnect().catch(() => {});
    if (server) await server.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("rejects an unknown server certificate and lists it as rejected", async function () {
    const error = await connectError(manager());
    expect(error, "connect must fail").to.be.an("error");
    expect(error.message).to.match(/BadCertificateUntrusted.*Trusted servers/);

    const cm = pki.getClientCertificateManager(clientPki);
    const { trusted, rejected } = await pki.listServerCertificates(cm);
    expect(trusted).to.have.length(0);
    expect(rejected).to.have.length(1);
    expect(rejected[0].applicationUri).to.match(/urn:/);
    expect(rejected[0].thumbprint).to.match(/^[0-9a-f]{40}$/);
  });

  it("connects once the rejected certificate is trusted", async function () {
    const cm = pki.getClientCertificateManager(clientPki);
    const [cert] = (await pki.listServerCertificates(cm)).rejected;
    await pki.trustServerCertificate(cm, cert.thumbprint);

    const listed = await pki.listServerCertificates(cm);
    expect(listed.trusted.map((c) => c.thumbprint)).to.deep.equal([
      cert.thumbprint,
    ]);
    expect(listed.rejected).to.have.length(0);

    const mgr = manager();
    await mgr.connect();
    const result = await mgr.read("i=2258");
    expect(result.statusCode).to.match(/^Good/);
    await mgr.disconnect();
  });

  it("presents the ApplicationURI of its certificate", async function () {
    const certUri = pki.certificateApplicationUri(
      pki.ownCertificateFile(clientPki),
    );
    expect(certUri).to.be.a("string");
    const mgr = manager({ applicationName: "Another Name" });
    await mgr.connect();
    expect(mgr.client._applicationUri).to.equal(certUri);
    await mgr.disconnect();
  });

  it("rejects a server that comes back with a different certificate", async function () {
    await server.shutdown();
    server = await startServer("server-b");

    const error = await connectError(manager());
    expect(error, "connect must fail").to.be.an("error");
    const cm = pki.getClientCertificateManager(clientPki);
    const { trusted, rejected } = await pki.listServerCertificates(cm);
    expect(trusted).to.have.length(1);
    expect(rejected).to.have.length(1);
    expect(rejected[0].thumbprint).to.not.equal(trusted[0].thumbprint);
  });

  it("trusts a server certificate configured on the endpoint", async function () {
    const serverCert = path.join(tmp, "server-b", "own/certs/certificate.pem");
    expect(fs.existsSync(serverCert), serverCert).to.equal(true);

    const mgr = manager({ caCertificateFile: serverCert });
    await mgr.connect();
    expect((await mgr.read("i=2258")).statusCode).to.match(/^Good/);
    await mgr.disconnect();
  });

  it("moves a trusted certificate back to rejected", async function () {
    const cm = pki.getClientCertificateManager(clientPki);
    const before = await pki.listServerCertificates(cm);
    const target = before.trusted[0];
    await pki.rejectServerCertificate(cm, target.thumbprint);
    const after = await pki.listServerCertificates(cm);
    expect(after.trusted.map((c) => c.thumbprint)).to.not.include(
      target.thumbprint,
    );
    expect(after.rejected.map((c) => c.thumbprint)).to.include(
      target.thumbprint,
    );
  });

  it("answers an unknown thumbprint with 404", async function () {
    const cm = pki.getClientCertificateManager(clientPki);
    let error = null;
    try {
      await pki.trustServerCertificate(cm, "00".repeat(20));
    } catch (e) {
      error = e;
    }
    expect(error && error.status).to.equal(404);
  });
});

describe("client PKI: adopting the previous PKI", function () {
  let tmp;

  beforeEach(function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-adopt-"));
  });
  afterEach(function () {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function legacyPki() {
    const legacy = path.join(tmp, "legacy");
    fs.mkdirSync(path.join(legacy, "own/certs"), { recursive: true });
    fs.mkdirSync(path.join(legacy, "own/private"), { recursive: true });
    fs.mkdirSync(path.join(legacy, "trusted/certs"), { recursive: true });
    fs.writeFileSync(
      path.join(legacy, "own/certs/client_certificate.pem"),
      "c",
    );
    fs.writeFileSync(path.join(legacy, "own/private/private_key.pem"), "k");
    fs.writeFileSync(path.join(legacy, "trusted/certs/server.pem"), "s");
    fs.writeFileSync(
      path.join(legacy, "own/certs/client_certificate.pem.mutex"),
      "",
    );
    return legacy;
  }

  it("copies the previous PKI into a new folder, without lock files", function () {
    const legacy = legacyPki();
    const target = path.join(tmp, "userdir", "opcua-client-pki");
    expect(pki.adoptLegacyPki(target, legacy)).to.equal(legacy);
    expect(
      fs.readFileSync(path.join(target, "own/private/private_key.pem"), "utf8"),
    ).to.equal("k");
    expect(
      fs.existsSync(path.join(target, "trusted/certs/server.pem")),
    ).to.equal(true);
    expect(
      fs.existsSync(
        path.join(target, "own/certs/client_certificate.pem.mutex"),
      ),
    ).to.equal(false);
  });

  it("leaves an existing PKI folder alone", function () {
    const legacy = legacyPki();
    const target = path.join(tmp, "existing");
    fs.mkdirSync(target);
    expect(pki.adoptLegacyPki(target, legacy)).to.equal(null);
    expect(fs.readdirSync(target)).to.have.length(0);
  });

  it("does nothing without a previous client certificate", function () {
    const target = path.join(tmp, "fresh");
    expect(pki.adoptLegacyPki(target, path.join(tmp, "missing"))).to.equal(
      null,
    );
    expect(fs.existsSync(target)).to.equal(false);
  });
});
