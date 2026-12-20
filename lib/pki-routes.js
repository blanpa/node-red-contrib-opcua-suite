"use strict";

/**
 * Admin routes of a PKI (lib/opcua-pki.js) for the editor: the certificates
 * of the other side (trust / reject), certificate authorities with their
 * revocation lists, and the own certificate (show, renew, CSR, install).
 *
 * The endpoint dialog manages the client PKI under /opcua-endpoint, the
 * server dialog the server PKI under /opcua-server, with the same widget
 * (OpcUaEditor.pkiPanel in resources/opcua-editor.js).
 */

const { permission } = require("./cert-store");
const {
  listPeerCertificates,
  trustPeerCertificate,
  rejectPeerCertificate,
  listAuthorities,
  addAuthority,
  addRevocationList,
  removeAuthority,
  ownCertificateInfo,
  renewOwnCertificate,
  createOwnCertificateRequest,
  installOwnCertificate,
} = require("./opcua-pki");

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
 * @param {object} RED
 * @param {object} opts
 * @param {string} opts.base       route prefix, e.g. "/opcua-endpoint"
 * @param {"client"|"server"} opts.role
 * @param {string} opts.folder     the PKI folder
 * @param {() => object} opts.pki  returns the certificate manager
 * @param {string} opts.peersPath  e.g. "server-certs"
 * @param {string} opts.ownPath    e.g. "client-cert"
 */
function registerPkiRoutes(RED, opts) {
  if (!RED.httpAdmin) return;
  const { base, role, folder, pki, peersPath, ownPath } = opts;
  const needsRead = permission(RED, "flows.read");
  const needsWrite = permission(RED, "flows.write");
  const body = (req) => req.body || {};
  // Errors thrown synchronously (a bad upload) answer like rejected ones.
  const reply = (res, work) =>
    Promise.resolve()
      .then(work)
      .then(
        (result) => res.json(result),
        (error) =>
          res.status(error.status || 500).json({ error: error.message }),
      );

  // Trusted and rejected certificates of the other side. One that is not
  // trusted yet shows up under "rejected" after its first attempt.
  RED.httpAdmin.get(`${base}/${peersPath}`, needsRead, (req, res) =>
    reply(res, () => listPeerCertificates(pki())),
  );
  RED.httpAdmin.post(`${base}/${peersPath}/trust`, needsWrite, (req, res) =>
    reply(res, () => trustPeerCertificate(pki(), body(req).thumbprint)),
  );
  RED.httpAdmin.post(`${base}/${peersPath}/reject`, needsWrite, (req, res) =>
    reply(res, () => rejectPeerCertificate(pki(), body(req).thumbprint)),
  );

  // Certificate authorities (company CAs) and their revocation lists.
  RED.httpAdmin.get(`${base}/authorities`, needsRead, (req, res) =>
    reply(res, () => listAuthorities(pki())),
  );
  RED.httpAdmin.post(`${base}/authorities`, needsWrite, (req, res) =>
    reply(res, () =>
      addAuthority(pki(), uploaded(body(req)), {
        trust: body(req).trust !== false,
      }),
    ),
  );
  RED.httpAdmin.post(`${base}/authorities/crl`, needsWrite, (req, res) =>
    reply(res, () => addRevocationList(pki(), uploaded(body(req)))),
  );
  RED.httpAdmin.post(`${base}/authorities/remove`, needsWrite, (req, res) =>
    reply(res, () => removeAuthority(pki(), body(req).thumbprint)),
  );

  // The own certificate: show and download it (the other side may have to
  // trust it), renew it, or replace it by one a CA signed.
  RED.httpAdmin.get(`${base}/${ownPath}`, needsRead, (req, res) =>
    reply(res, () => {
      pki();
      return ownCertificateInfo(folder, role) || {};
    }),
  );
  RED.httpAdmin.post(`${base}/${ownPath}/renew`, needsWrite, (req, res) =>
    reply(res, () =>
      renewOwnCertificate(pki(), { validityDays: body(req).validityDays }),
    ),
  );
  RED.httpAdmin.post(`${base}/${ownPath}/csr`, needsWrite, (req, res) =>
    reply(res, () => createOwnCertificateRequest(pki())),
  );
  RED.httpAdmin.post(`${base}/${ownPath}/install`, needsWrite, (req, res) =>
    reply(res, () => installOwnCertificate(pki(), uploaded(body(req)))),
  );
}

module.exports = { registerPkiRoutes, uploaded };
