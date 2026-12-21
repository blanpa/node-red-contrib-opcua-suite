"use strict";

/**
 * Integration test: a company CA in the client PKI (lib/opcua-pki.js),
 * against a SignAndEncrypt server whose certificate that CA issued.
 *
 * - a server certificate of an unknown CA is refused;
 * - trusting the CA is not enough: OPC UA requires its revocation list (CRL)
 *   and refuses with BadCertificateRevocationUnknown until there is one;
 * - with the CRL the server is accepted, without trusting its certificate;
 * - after the CA revoked the server certificate (a new CRL) it is refused;
 * - the client's own certificate can be renewed, or replaced by one the CA
 *   signed from the client's certificate signing request.
 */

const { testPort } = require("./helpers/test-port");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { expect } = require("chai");
const { X509Certificate } = require("crypto");
const {
  OPCUAServer,
  OPCUACertificateManager,
  MessageSecurityMode,
  SecurityPolicy,
} = require("node-opcua");
const { CertificateAuthority } = require("node-opcua-pki");

const OpcUaClientManager = require("../lib/opcua-client-manager");
const pki = require("../lib/opcua-pki");

const PORT = testPort("integration-company-ca");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/CaTest`;

describe("Integration: company CA, revocation lists, client certificate", function () {
  this.timeout(120000);

  let tmp;
  let ca;
  let serverCertDer;
  let server;
  let clientPki;
  let cm;

  const pem = (der, type = "CERTIFICATE") =>
    `-----BEGIN ${type}-----\n${der
      .toString("base64")
      .replace(/(.{64})/g, "$1\n")}\n-----END ${type}-----\n`;

  async function connectError() {
    const mgr = new OpcUaClientManager({
      endpointUrl: ENDPOINT,
      securityMode: "SignAndEncrypt",
      securityPolicy: "Basic256Sha256",
      pkiFolder: clientPki,
      maxReconnectAttempts: 0,
      operationTimeout: 10000,
    });
    try {
      await mgr.connect();
      await mgr.read("i=2258");
    } catch (error) {
      return error;
    } finally {
      await mgr.disconnect();
    }
    return null;
  }

  before(async function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-ca-"));
    ca = new CertificateAuthority({
      keySize: 2048,
      location: path.join(tmp, "ca"),
      subject: "/CN=Acme Root CA/O=Acme",
      backend: "native",
    });
    await ca.initialize();
    const issued = await ca.generateKeyPairAndSignDER({
      applicationUri: "urn:acme:plc1",
      subject: "/CN=PLC1/O=Acme",
      dns: ["localhost", os.hostname()],
      validity: 365,
    });
    serverCertDer = issued.certificateDer;
    const certFile = path.join(tmp, "server.pem");
    const keyFile = path.join(tmp, "server.key");
    fs.writeFileSync(certFile, pem(serverCertDer));
    fs.writeFileSync(
      keyFile,
      issued.privateKey.hidden.export({ type: "pkcs8", format: "pem" }),
    );

    const serverCm = new OPCUACertificateManager({
      rootFolder: path.join(tmp, "server-pki"),
      automaticallyAcceptUnknownCertificate: true,
    });
    await serverCm.initialize();
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/CaTest",
      certificateFile: certFile,
      privateKeyFile: keyFile,
      serverCertificateManager: serverCm,
      serverInfo: { applicationUri: "urn:acme:plc1" },
      securityModes: [MessageSecurityMode.SignAndEncrypt],
      securityPolicies: [SecurityPolicy.Basic256Sha256],
      allowAnonymous: true,
    });
    await server.start();

    clientPki = path.join(tmp, "client-pki");
    cm = pki.getCertificateManager(clientPki, { adoptFrom: null });
  });

  after(async function () {
    if (server) await server.shutdown();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses a server certificate of an unknown CA", async function () {
    const error = await connectError();
    expect(error.message).to.match(/BadCertificate/);
    expect(error.message).to.match(/Certificate authorities|Trusted servers/);
  });

  it("refuses a CA without its revocation list", async function () {
    const added = await pki.addAuthority(
      cm,
      Buffer.from(ca.getCACertificatePEM()),
    );
    expect(added).to.have.length(1);
    const list = await pki.listAuthorities(cm);
    expect(list).to.have.length(1);
    expect(list[0]).to.include({ trusted: true, crl: null });
    expect(list[0].subject).to.match(/Acme Root CA/);

    const error = await connectError();
    expect(error.message).to.match(/BadCertificateRevocationUnknown/);
    expect(error.message).to.match(/revocation list \(CRL\)/);
  });

  it("accepts the server once the CA's CRL is there", async function () {
    const info = await pki.addRevocationList(cm, Buffer.from(ca.getCRLPEM()));
    expect(info.issuer).to.equal("Acme Root CA");
    expect(info.revoked).to.equal(0);
    expect(await connectError()).to.equal(null);

    const list = await pki.listAuthorities(cm);
    expect(list[0].crl.revoked).to.equal(0);
    expect(list[0].crlExpired).to.equal(false);
    // The server certificate itself was never trusted.
    const servers = await pki.listPeerCertificates(cm);
    expect(servers.trusted).to.have.length(0);
  });

  it("refuses the server after the CA revoked its certificate", async function () {
    await ca.revokeCertificateDER(serverCertDer, "keyCompromise");
    const info = await pki.addRevocationList(cm, ca.getCRLDER());
    expect(info.revoked).to.equal(1);
    const error = await connectError();
    expect(error.message).to.match(/BadCertificateRevoked/);
    expect(error.message).to.match(/revoked the server certificate/);
  });

  it("rejects files that are not what they should be", async function () {
    // generateKeyPairAndSignDER returns the chain; the leaf alone is no CA.
    const leaf = new X509Certificate(serverCertDer).raw;
    const notCa = await pki
      .addAuthority(cm, Buffer.from(pem(leaf)))
      .catch((e) => e);
    expect(notCa.status).to.equal(400);
    expect(notCa.message).to.match(/no CA certificate/);

    const other = new CertificateAuthority({
      keySize: 2048,
      location: path.join(tmp, "other-ca"),
      subject: "/CN=Other CA",
      backend: "native",
    });
    await other.initialize();
    const foreign = await pki
      .addRevocationList(cm, other.getCRLDER())
      .catch((e) => e);
    expect(foreign.status).to.equal(400);
    expect(foreign.message).to.match(/"Other CA".*add its CA certificate/);

    const garbage = await pki
      .addAuthority(cm, Buffer.from("hello"))
      .catch((e) => e);
    expect(garbage.status).to.equal(400);
  });

  it("removes a CA with its revocation lists", async function () {
    const [entry] = await pki.listAuthorities(cm);
    await pki.removeAuthority(cm, entry.thumbprint);
    expect(await pki.listAuthorities(cm)).to.have.length(0);
    expect(fs.readdirSync(cm.crlFolder)).to.have.length(0);
    const error = await connectError();
    expect(error.message).to.match(/BadCertificate/);
  });

  it("shows the client's own certificate", function () {
    const own = pki.ownCertificateInfo(clientPki);
    expect(own.applicationUri).to.match(/^urn:/);
    expect(own.selfSigned).to.equal(true);
    expect(own.daysLeft).to.be.above(300);
    expect(own.expiresSoon).to.equal(false);
    expect(own.pem).to.match(/^-----BEGIN CERTIFICATE-----/);
  });

  it("renews the client certificate with the same key and URI", async function () {
    const before = pki.ownCertificateInfo(clientPki);
    const after = await pki.renewOwnCertificate(cm, { validityDays: 20 });
    expect(after.thumbprint).to.not.equal(before.thumbprint);
    expect(after.applicationUri).to.equal(before.applicationUri);
    expect(after.expiresSoon).to.equal(true);
    const certs = path.dirname(pki.ownCertificateFile(clientPki));
    expect(fs.readdirSync(certs).some((f) => f.endsWith(".previous"))).to.equal(
      true,
    );
    // Same key: the new certificate fits the private key.
    const { createPrivateKey } = require("crypto");
    expect(
      new X509Certificate(after.pem).checkPrivateKey(
        createPrivateKey(fs.readFileSync(cm.privateKey)),
      ),
    ).to.equal(true);
  });

  it("installs a client certificate the CA signed from the request", async function () {
    const { csr, applicationUri } = await pki.createOwnCertificateRequest(cm);
    expect(csr).to.match(/^-----BEGIN CERTIFICATE REQUEST-----/);
    const der = Buffer.from(
      csr.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""),
      "base64",
    );
    const signed = await ca.signCertificateRequestFromDER(der, {
      validity: 365,
      applicationUri,
    });
    const chain = pem(signed) + ca.getCACertificatePEM();
    const own = await pki.installOwnCertificate(cm, Buffer.from(chain));
    expect(own.selfSigned).to.equal(false);
    expect(own.issuer).to.match(/Acme Root CA/);
    expect(own.applicationUri).to.equal(applicationUri);
    expect(own.daysLeft).to.be.above(300);

    // A certificate for another key is refused.
    const foreign = await pki
      .installOwnCertificate(cm, Buffer.from(pem(serverCertDer)))
      .catch((e) => e);
    expect(foreign.status).to.equal(400);
    expect(foreign.message).to.match(/not for this client's key/);
  });
});
