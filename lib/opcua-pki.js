"use strict";

/**
 * The PKIs of the package: one for its OPC UA clients, one for its embedded
 * servers. Each holds the application's own certificate and private key and
 * the certificates of the other side (servers for a client, clients for a
 * server) it trusts or has rejected, plus CAs and revocation lists.
 *
 * Without them both used node-opcua's default PKI under the home directory,
 * with two problems:
 *
 * - Whether an unknown certificate was accepted depended on the node-opcua
 *   version installed: up to 2.179 the default PKI accepted any certificate
 *   (a swapped one too, so a man in the middle went unnoticed); later
 *   versions reject it, and the only way to trust it was moving a file
 *   inside the container.
 * - In Docker the home directory is not in the /data volume, so a new
 *   container created a new certificate, which the other side then had to
 *   trust again.
 *
 * These PKIs live in Node-RED's user directory, never accept an unknown
 * certificate on their own, and are managed from the endpoint dialog
 * (client) and the server dialog (server).
 */

const fs = require("fs");
const path = require("path");
const { X509Certificate } = require("crypto");
const { OPCUACertificateManager } = require("node-opcua");
const { withPkiLock } = require("./pki-lock");
const { requireOpcua } = require("./opcua-utils");

const CERT_FILE_RE = /\.(pem|der|crt|cer)$/i;

/**
 * What differs between the two PKIs: the folder in the user directory, the
 * file node-opcua keeps the own certificate in, and names for messages.
 */
const ROLES = {
  client: {
    folder: "opcua-client-pki",
    ownFile: "client_certificate.pem",
    self: "client",
    peer: "server",
    peerList: "Trusted servers",
  },
  server: {
    folder: "opcua-server-pki",
    ownFile: "certificate.pem",
    self: "server",
    peer: "client",
    peerList: "Trusted clients",
  },
};

const managers = new Map();
// Role of every manager handed out, for the functions that get only the manager.
const managerRoles = new WeakMap();

function roleInfo(role) {
  const info = ROLES[role || "client"];
  if (!info) throw new Error(`Unknown PKI role "${role}"`);
  return info;
}

const roleOf = (cm) => managerRoles.get(cm) || "client";

/** Folder of the client PKI inside a Node-RED user directory. */
function clientPkiFolder(userDir) {
  return path.join(userDir, ROLES.client.folder);
}

/** Folder of the embedded servers' PKI inside a Node-RED user directory. */
function serverPkiFolder(userDir) {
  return path.join(userDir, ROLES.server.folder);
}

/**
 * node-opcua's default PKI folder, which clients and servers used before
 * these PKIs existed (resolved the way node-opcua resolves it). Clients and
 * servers shared it, each with its own certificate file and the same key.
 */
function legacyPkiFolder() {
  const cmMain = require.resolve("node-opcua-certificate-manager", {
    paths: [path.dirname(require.resolve("node-opcua"))],
  });
  const envPathsModule = require(
    require.resolve("env-paths", { paths: [path.dirname(cmMain)] }),
  );
  const envPaths = envPathsModule.default || envPathsModule;
  return path.join(envPaths("node-opcua-default").config, "PKI");
}

/**
 * Copies the legacy PKI into `rootFolder` when `rootFolder` does not exist
 * yet, so the application keeps its certificate (the other side keeps
 * accepting it) and the certificates trusted so far. Nothing is copied when
 * the legacy PKI has no certificate of this role.
 * @returns {string|null} the folder copied from, or null
 */
function adoptLegacyPki(
  rootFolder,
  legacyFolder = legacyPkiFolder(),
  role = "client",
) {
  if (fs.existsSync(rootFolder)) return null;
  const legacyCert = path.join(
    legacyFolder,
    "own/certs",
    roleInfo(role).ownFile,
  );
  if (!fs.existsSync(legacyCert)) return null;
  fs.cpSync(legacyFolder, rootFolder, {
    recursive: true,
    preserveTimestamps: true,
    // Lock files belong to the process that held them.
    filter: (src) => !src.endsWith(".mutex") && path.basename(src) !== "mutex",
  });
  return legacyFolder;
}

/**
 * The certificate manager for `rootFolder`, one per folder and process.
 * It is never disposed: every OPCUAClient disposes its manager on
 * disconnect, a server on shutdown, and the extra reference keeps a shared
 * one alive.
 * @param {string} rootFolder
 * @param {object} [opts]
 * @param {"client"|"server"} [opts.role] whose PKI (default client)
 * @param {(text: string) => void} [opts.log]
 * @param {string|null} [opts.adoptFrom] PKI to copy into a new folder
 *   (default node-opcua's default PKI; null copies nothing)
 */
function getCertificateManager(rootFolder, opts = {}) {
  const role = opts.role || "client";
  const self = roleInfo(role).self;
  let cm = managers.get(rootFolder);
  if (!cm) {
    try {
      const from =
        opts.adoptFrom === null
          ? null
          : adoptLegacyPki(
              rootFolder,
              opts.adoptFrom || legacyPkiFolder(),
              role,
            );
      if (from && opts.log) {
        opts.log(`OPC UA ${self} PKI copied from ${from} to ${rootFolder}`);
      }
    } catch (error) {
      if (opts.log) {
        opts.log(
          `OPC UA ${self} PKI: could not copy the previous PKI (${error.message}); ` +
            `a new ${self} certificate is created`,
        );
      }
    }
    cm = new OPCUACertificateManager({
      name: "PKI",
      rootFolder,
      automaticallyAcceptUnknownCertificate: false,
    });
    cm.referenceCounter++;
    managers.set(rootFolder, cm);
    managerRoles.set(cm, role);
  }
  return cm;
}

/** Initialises the manager (creates folders and the key pair) once. */
function initialized(cm) {
  return withPkiLock(() => cm.initialize()).then(() => cm);
}

/** The own certificate node-opcua creates in a PKI folder. */
function ownCertificateFile(rootFolder, role = "client") {
  return path.join(rootFolder, "own/certs", roleInfo(role).ownFile);
}

/**
 * The ApplicationURI in a client certificate, or null when the file does not
 * exist (yet) or names none. node-opcua builds the client's URI from the host
 * name, which in Docker changes with every new container, while the
 * certificate keeps the URI it was created with; strict servers refuse a
 * client whose URI differs from its certificate's (BadCertificateUriInvalid).
 * Presenting the certificate's URI keeps the two equal.
 */
function certificateApplicationUri(file) {
  try {
    const cert = new X509Certificate(fs.readFileSync(file));
    const match = /URI:([^,]+)/.exec(cert.subjectAltName || "");
    return match ? match[1].trim() : null;
  } catch (_e) {
    return null;
  }
}

/** Reads a PEM or DER certificate file; returns the X509Certificate. */
function readCertificateFile(file) {
  return new X509Certificate(fs.readFileSync(file));
}

function thumbprintOf(cert) {
  return cert.fingerprint.replace(/:/g, "").toLowerCase();
}

function describe(cert, file) {
  const uri = /URI:([^,]+)/.exec(cert.subjectAltName || "");
  return {
    thumbprint: thumbprintOf(cert),
    subject: cert.subject.replace(/\n/g, ", "),
    applicationUri: uri ? uri[1].trim() : "",
    validFrom: new Date(cert.validFrom).toISOString(),
    validTo: new Date(cert.validTo).toISOString(),
    file: path.basename(file),
  };
}

function listFolder(folder) {
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch (_e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!CERT_FILE_RE.test(name)) continue;
    const file = path.join(folder, name);
    try {
      const cert = readCertificateFile(file);
      out.push({ cert, file, info: describe(cert, file) });
    } catch (_e) {
      /* not a certificate */
    }
  }
  return out;
}

/**
 * Certificates of the other side (servers in the client PKI, clients in the
 * server PKI) in a folder, without the PKI's own ones, which node-opcua adds
 * to the trusted certificates itself.
 */
function peerCertificatesIn(cm, folder) {
  const own = new Set(
    listFolder(path.join(cm.rootDir, "own/certs")).map(
      (c) => c.info.thumbprint,
    ),
  );
  // CAs are listed as certificate authorities.
  return listFolder(folder).filter(
    (c) => !own.has(c.info.thumbprint) && !c.cert.ca,
  );
}

/** Trusted and rejected certificates of the other side. */
async function listPeerCertificates(cm) {
  await initialized(cm);
  return {
    trusted: peerCertificatesIn(cm, cm.trustedFolder).map((c) => c.info),
    rejected: peerCertificatesIn(cm, cm.rejectedFolder).map((c) => c.info),
  };
}

function findByThumbprint(cm, thumbprint) {
  const wanted = String(thumbprint || "").toLowerCase();
  return [
    ...peerCertificatesIn(cm, cm.rejectedFolder),
    ...peerCertificatesIn(cm, cm.trustedFolder),
  ].find((c) => c.info.thumbprint === wanted);
}

function notFound() {
  const error = new Error("Certificate not found");
  error.status = 404;
  return error;
}

/** Moves a rejected certificate of the other side to the trusted ones. */
async function trustPeerCertificate(cm, thumbprint) {
  await initialized(cm);
  const found = findByThumbprint(cm, thumbprint);
  if (!found) throw notFound();
  await cm.trustCertificate(found.cert.raw);
  return found.info;
}

/** Moves a trusted certificate of the other side back to the rejected ones. */
async function rejectPeerCertificate(cm, thumbprint) {
  await initialized(cm);
  const found = findByThumbprint(cm, thumbprint);
  if (!found) throw notFound();
  await cm.rejectCertificate(found.cert.raw);
  return found.info;
}

/**
 * Trusts the server certificate configured on an endpoint. Configuring it is
 * the user's explicit statement that this server is the right one.
 */
async function trustCertificateFile(cm, file) {
  await initialized(cm);
  await cm.trustCertificate(readCertificateFile(file).raw);
}

// ─── Certificate authorities and revocation lists ───
//
// A company CA that issued the server certificates is trusted once instead
// of every server certificate (OPC 10000-4, 6.1.3): a server certificate
// issued by a trusted CA is accepted. OPC UA then requires the CA's
// revocation list (CRL): without one the check ends in
// BadCertificateRevocationUnknown, with one listing the server certificate
// in BadCertificateRevoked. A CA that is only needed to complete a chain
// (an intermediate's root, say) is added as an issuer without being trusted.

const crypto = () => requireOpcua("node-opcua-crypto");

/** DER of an uploaded PEM or DER file; several PEM blocks concatenated. */
function toDer(data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data || "");
  const text = buffer.toString("latin1");
  if (text.includes("-----BEGIN")) return crypto().convertPEMtoDER(text);
  return buffer;
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

/** The certificates in an uploaded file (a PEM bundle may hold several). */
function certificatesIn(data) {
  let ders;
  try {
    ders = crypto().split_der(toDer(data));
  } catch (_e) {
    throw badRequest("The file is not a certificate (PEM or DER)");
  }
  return ders.map((der) => {
    try {
      return new X509Certificate(der);
    } catch (_e) {
      throw badRequest("The file is not a certificate (PEM or DER)");
    }
  });
}

function crlInfo(crlDer, file) {
  const crl = crypto().exploreCertificateRevocationList(crlDer).tbsCertList;
  return {
    issuer: crl.issuer.commonName || "",
    issuerFingerprint: crl.issuerFingerprint,
    thisUpdate: new Date(crl.thisUpdate).toISOString(),
    nextUpdate: crl.nextUpdate ? new Date(crl.nextUpdate).toISOString() : null,
    revoked: (crl.revokedCertificates || []).length,
    file: file ? path.basename(file) : undefined,
  };
}

function crlsIn(folder) {
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch (_e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    const file = path.join(folder, name);
    try {
      const der = toDer(fs.readFileSync(file));
      out.push({ der, info: crlInfo(der, file) });
    } catch (_e) {
      /* not a CRL */
    }
  }
  return out;
}

// A CRL names its CA by the fingerprint of the CA's subject name.
const subjectFingerprintOf = (cert) =>
  crypto().exploreCertificate(cert.raw).tbsCertificate.subjectFingerPrint;

/**
 * The CAs of the PKI: trusted ones (servers they issued are accepted) and
 * issuer-only ones, each with its newest revocation list.
 */
async function listAuthorities(cm) {
  await initialized(cm);
  const crls = [...crlsIn(cm.crlFolder), ...crlsIn(cm.issuersCrlFolder)].map(
    (c) => c.info,
  );
  const now = Date.now();
  const list = (folder, trusted) =>
    listFolder(folder)
      .filter((c) => c.cert.ca)
      .map((c) => {
        const crl = crls
          .filter((r) => r.issuerFingerprint === subjectFingerprintOf(c.cert))
          .sort((a, b) => b.thisUpdate.localeCompare(a.thisUpdate))[0];
        return {
          ...c.info,
          subjectFingerprint: subjectFingerprintOf(c.cert),
          trusted,
          crl: crl || null,
          crlExpired: !!(
            crl &&
            crl.nextUpdate &&
            Date.parse(crl.nextUpdate) < now
          ),
        };
      });
  const trusted = list(cm.trustedFolder, true);
  const seen = new Set(trusted.map((c) => c.thumbprint));
  return [
    ...trusted,
    ...list(cm.issuersCertFolder, false).filter((c) => !seen.has(c.thumbprint)),
  ];
}

/**
 * Adds the CA certificates of an uploaded file. `trust`: servers they issued
 * are accepted; otherwise they only complete chains.
 */
async function addAuthority(cm, data, { trust = true } = {}) {
  await initialized(cm);
  const certs = certificatesIn(data);
  const cas = certs.filter((c) => c.ca);
  if (!cas.length) {
    const { peer, peerList } = roleInfo(roleOf(cm));
    throw badRequest(
      `The file holds no CA certificate. A ${peer}'s own certificate is trusted under ${peerList}.`,
    );
  }
  for (const cert of cas) {
    await cm.addIssuer(cert.raw, false, trust);
  }
  return cas.map((c) => describe(c, "upload"));
}

/** Adds a CRL to the folder of the CA that issued it. */
async function addRevocationList(cm, data) {
  await initialized(cm);
  let der;
  let info;
  try {
    der = toDer(data);
    info = crlInfo(der);
  } catch (_e) {
    throw badRequest("The file is not a certificate revocation list (CRL)");
  }
  const ca = (await listAuthorities(cm)).find(
    (c) => c.subjectFingerprint === info.issuerFingerprint,
  );
  if (!ca) {
    throw badRequest(
      `The CRL is issued by "${info.issuer}", which is not among the certificate authorities: add its CA certificate first`,
    );
  }
  await cm.addRevocationList(der, ca.trusted ? "trusted" : "issuers");
  return info;
}

/** Removes a CA and its revocation lists. */
async function removeAuthority(cm, thumbprint) {
  await initialized(cm);
  const wanted = String(thumbprint || "").toLowerCase();
  const found = [
    ...listFolder(cm.trustedFolder),
    ...listFolder(cm.issuersCertFolder),
  ].find((c) => c.cert.ca && c.info.thumbprint === wanted);
  if (!found) throw notFound();
  await cm.removeRevocationListsForIssuer(found.cert.raw, "all");
  await cm.removeTrustedCertificate(wanted).catch(() => null);
  await cm.removeIssuer(wanted).catch(() => null);
  return found.info;
}

// ─── The application's own certificate ───

const EXPIRY_WARNING_DAYS = 30;

/** The own certificate of a PKI folder with its days left, or null. */
function ownCertificateInfo(rootFolder, role = "client") {
  const file = ownCertificateFile(rootFolder, role);
  let pem;
  let cert;
  try {
    pem = fs.readFileSync(file, "utf8");
    cert = readCertificateFile(file);
  } catch (_e) {
    return null;
  }
  const validTo = Date.parse(cert.validTo);
  return {
    ...describe(cert, file),
    issuer: cert.issuer.replace(/\n/g, ", "),
    selfSigned: cert.issuer === cert.subject,
    daysLeft: Math.floor((validTo - Date.now()) / 86400000),
    expiresSoon: validTo - Date.now() < EXPIRY_WARNING_DAYS * 86400000,
    pem,
  };
}

/** Subject, ApplicationURI and host names of the current certificate. */
function ownIdentity(cm) {
  const role = roleOf(cm);
  const name = `Node-RED OPC UA ${role === "server" ? "Server" : "Client"}`;
  const info = ownCertificateInfo(cm.rootDir, role);
  const cert =
    info && readCertificateFile(ownCertificateFile(cm.rootDir, role));
  const dns = cert
    ? [...(cert.subjectAltName || "").matchAll(/DNS:([^,]+)/g)].map((m) =>
        m[1].trim(),
      )
    : [];
  const os = require("os");
  return {
    applicationUri:
      (info && info.applicationUri) || `urn:${os.hostname()}:${name}`,
    subject: cert ? "/" + cert.subject.split("\n").join("/") : `/CN=${name}`,
    dns: dns.length ? dns : [os.hostname()],
  };
}

/** Moves the current certificate aside, so it can be put back by hand. */
function keepPrevious(file) {
  if (!fs.existsSync(file)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.copyFileSync(file, `${file}.${stamp}.previous`);
}

/**
 * A new self-signed own certificate with the same key, ApplicationURI and
 * host names. The other side, if it trusts the old one by thumbprint, must
 * trust the new one again. Clients use it from their next connection,
 * servers from their next start (deploy).
 */
async function renewOwnCertificate(cm, { validityDays = 3650 } = {}) {
  await initialized(cm);
  const role = roleOf(cm);
  const file = ownCertificateFile(cm.rootDir, role);
  const identity = ownIdentity(cm);
  const outputFile = `${file}.new`;
  await withPkiLock(async () => {
    fs.rmSync(outputFile, { force: true });
    await cm.createSelfSignedCertificate({
      ...identity,
      startDate: new Date(Date.now() - 86400000),
      validity: Number(validityDays) || 3650,
      outputFile,
    });
    keepPrevious(file);
    fs.renameSync(outputFile, file);
  });
  return ownCertificateInfo(cm.rootDir, role);
}

/** A certificate signing request for the own key, for a company CA. */
async function createOwnCertificateRequest(cm) {
  await initialized(cm);
  const csrFile = await cm.createCertificateRequest(ownIdentity(cm));
  const der = toDer(fs.readFileSync(csrFile));
  return {
    csr: crypto().toPem(der, "CERTIFICATE REQUEST"),
    applicationUri: ownIdentity(cm).applicationUri,
  };
}

/**
 * Installs an own certificate a CA signed for the own key (the answer to
 * createOwnCertificateRequest). The file may carry the CA chain.
 */
async function installOwnCertificate(cm, data) {
  await initialized(cm);
  const role = roleOf(cm);
  const { self } = roleInfo(role);
  const certs = certificatesIn(data);
  const leaf = certs.find((c) => !c.ca);
  if (!leaf) throw badRequest(`The file holds no ${self} certificate`);
  const { createPrivateKey } = require("crypto");
  const key = createPrivateKey(fs.readFileSync(cm.privateKey));
  if (!leaf.checkPrivateKey(key)) {
    throw badRequest(
      `The certificate is not for this ${self}'s key: sign the request created here`,
    );
  }
  if (!/URI:/.test(leaf.subjectAltName || "")) {
    throw badRequest(
      "The certificate has no ApplicationURI (subjectAltName URI), which OPC UA requires",
    );
  }
  const file = ownCertificateFile(cm.rootDir, role);
  const pem = [leaf, ...certs.filter((c) => c !== leaf)]
    .map((c) => c.toString())
    .join("");
  await withPkiLock(async () => {
    keepPrevious(file);
    fs.writeFileSync(file, pem);
  });
  // The chain's CAs complete the chain sent to the other side.
  for (const ca of certs.filter((c) => c.ca)) {
    await cm.addIssuer(ca.raw, false, false);
  }
  return ownCertificateInfo(cm.rootDir, role);
}

module.exports = {
  clientPkiFolder,
  serverPkiFolder,
  legacyPkiFolder,
  adoptLegacyPki,
  getCertificateManager,
  ownCertificateFile,
  certificateApplicationUri,
  readCertificateFile,
  listPeerCertificates,
  trustPeerCertificate,
  rejectPeerCertificate,
  trustCertificateFile,
  listAuthorities,
  addAuthority,
  addRevocationList,
  removeAuthority,
  ownCertificateInfo,
  renewOwnCertificate,
  createOwnCertificateRequest,
  installOwnCertificate,
  EXPIRY_WARNING_DAYS,
};
