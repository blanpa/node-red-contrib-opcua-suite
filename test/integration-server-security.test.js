"use strict";

/**
 * Integration test: security of the embedded server node — security modes,
 * anonymous access, users with roles (lib/server-security.js) and the
 * server PKI with its trusted clients (lib/opcua-pki.js, lib/pki-routes.js).
 * Real node-opcua servers run through the Node-RED node; real clients
 * connect to them.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const sinon = require("sinon");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  OPCUAClient,
  MessageSecurityMode,
  SecurityPolicy,
  UserTokenType,
  StatusCodes,
  DataType,
  Variant,
  AttributeIds,
  ClientSubscription,
  ClientMonitoredItem,
  TimestampsToReturn,
  constructEventFilter,
} = require("node-opcua");
const pki = require("../lib/opcua-pki");
const { hashPassword } = require("../lib/server-security");

const PORT_SECURED = testPort("integration-server-security");
const PORT_LOCKED = PORT_SECURED + 1;
const PORT_LEGACY = PORT_SECURED + 2;

function createRED(userDir) {
  const types = {};
  const routes = {};
  const route =
    (method) =>
    (p, ...handlers) => {
      routes[`${method} ${p}`] = handlers[handlers.length - 1];
    };
  return {
    settings: { userDir },
    httpAdmin: { get: route("GET"), post: route("POST") },
    log: { info: () => {} },
    nodes: {
      createNode(node, config) {
        Object.assign(node, config);
        node.credentials = config.credentials;
        node._events = {};
        node.on = (event, cb) =>
          (node._events[event] = node._events[event] || []).push(cb);
        node.status = sinon.stub();
        node.log = sinon.stub();
        node.warn = sinon.stub();
        node.error = sinon.stub();
      },
      registerType(name, ctor, opts) {
        types[name] = { constructor: ctor, opts };
      },
      _types: types,
    },
    _routes: routes,
  };
}

/** Calls an admin route like Express would; resolves { status, body }. */
function call(RED, method, route, body) {
  const handler = RED._routes[`${method} ${route}`];
  if (!handler) throw new Error(`no route ${method} ${route}`);
  return new Promise((resolve) => {
    const res = {
      code: 200,
      status(c) {
        this.code = c;
        return this;
      },
      json(b) {
        resolve({ status: this.code, body: b });
      },
    };
    handler({ body: body || {} }, res);
  });
}

async function startServer(RED, config) {
  const node = {};
  RED.nodes._types["opcua-server"].constructor.call(node, config);
  for (let i = 0; i < 400 && !node.server; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(node.server, "server failed to start").to.exist;
  return node;
}

async function stopServer(node) {
  const close = node && node._events.close && node._events.close[0];
  if (close) await new Promise((resolve) => close(false, resolve));
}

async function invoke(node, msg) {
  let err = null;
  await node._events.input[0](
    msg,
    () => {},
    (e) => {
      err = e || null;
    },
  );
  expect(err, msg.command).to.equal(null);
  return msg;
}

/** A variable made writable and an object with a method, in ns=1. */
async function buildAddressSpace(node) {
  const variable = await invoke(node, {
    command: "addVariable",
    variableName: "Setpoint",
    datatype: "Double",
    initialValue: 1.5,
  });
  await invoke(node, { command: "setWritable", nodeId: variable.nodeId });
  const object = await invoke(node, {
    command: "addObject",
    objectName: "Machine",
  });
  const method = await invoke(node, {
    command: "addMethod",
    methodName: "Reset",
    parentNodeId: object.nodeId,
  });
  return {
    variableId: variable.nodeId,
    objectId: object.nodeId,
    methodId: method.nodeId,
  };
}

async function withSession(url, identity, fn, clientOptions = {}) {
  const client = OPCUAClient.create({
    endpointMustExist: false,
    connectionStrategy: { maxRetry: 0 },
    ...clientOptions,
  });
  await client.connect(url);
  try {
    const session = await client.createSession(identity);
    try {
      return await fn(session);
    } finally {
      await session.close();
    }
  } finally {
    await client.disconnect();
  }
}

const writeValue = (session, nodeId, value) =>
  session.write({
    nodeId,
    attributeId: AttributeIds.Value,
    value: { value: new Variant({ dataType: DataType.Double, value }) },
  });

const callMethod = (session, ids) =>
  session.call({ objectId: ids.objectId, methodId: ids.methodId });

describe("opcua-server security (integration)", function () {
  this.timeout(60000);

  let tmp;
  let RED;

  before(function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-server-sec-"));
    const userDir = path.join(tmp, "userdir");
    // An existing (empty) server PKI folder: nothing is copied from
    // node-opcua's default PKI in the developer's home directory.
    fs.mkdirSync(pki.serverPkiFolder(userDir), { recursive: true });
    RED = createRED(userDir);
    const p = path.resolve(__dirname, "..", "nodes", "opcua-server.js");
    delete require.cache[require.resolve(p)];
    require(p)(RED);
  });

  after(function () {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("anonymous read-only, users with roles, all security modes", function () {
    let node;
    let ids;
    const url = `opc.tcp://localhost:${PORT_SECURED}/UA/NodeRED`;
    const operator = {
      type: UserTokenType.UserName,
      userName: "op",
      password: "op-secret",
    };
    const viewer = {
      type: UserTokenType.UserName,
      userName: "viewer",
      password: "viewer-secret",
    };

    before(async function () {
      const users = [
        {
          name: "op",
          role: "readwrite",
          hash: await hashPassword("op-secret"),
        },
        {
          name: "viewer",
          role: "read",
          hash: await hashPassword("viewer-secret"),
        },
      ];
      node = await startServer(RED, {
        port: PORT_SECURED,
        serverName: "SecurityTest",
        anonymousAccess: "read",
        securityNone: true,
        securitySign: true,
        securitySignAndEncrypt: true,
        credentials: { users: JSON.stringify(users) },
      });
      ids = await buildAddressSpace(node);
    });

    after(() => stopServer(node));

    it("logs no anonymous-write warning and keeps the server PKI in the user directory", function () {
      expect(node.warn.called).to.equal(false);
      expect(
        fs.existsSync(
          pki.ownCertificateFile(
            pki.serverPkiFolder(path.join(tmp, "userdir")),
            "server",
          ),
        ),
      ).to.equal(true);
    });

    it("lets an anonymous client read but not write or call", async function () {
      await withSession(url, undefined, async (session) => {
        // Namespace 0 (no role policy of its own) stays readable.
        const state = await session.read({ nodeId: "i=2259" });
        expect(state.statusCode.name).to.equal("Good");
        const value = await session.read({ nodeId: ids.variableId });
        expect(value.statusCode.name).to.equal("Good");
        expect(value.value.value).to.equal(1.5);
        const write = await writeValue(session, ids.variableId, 2);
        expect(write.name).to.equal("BadUserAccessDenied");
        const result = await callMethod(session, ids);
        expect(result.statusCode.name).to.equal("BadUserAccessDenied");
      });
    });

    it("delivers server events to an anonymous client", async function () {
      await withSession(url, undefined, async (session) => {
        const subscription = ClientSubscription.create(session, {
          requestedPublishingInterval: 100,
          requestedLifetimeCount: 100,
          requestedMaxKeepAliveCount: 10,
          publishingEnabled: true,
        });
        const item = ClientMonitoredItem.create(
          subscription,
          { nodeId: "i=2253", attributeId: AttributeIds.EventNotifier },
          {
            samplingInterval: 0,
            queueSize: 10,
            filter: constructEventFilter(["Message", "Severity"]),
          },
          TimestampsToReturn.Both,
        );
        const received = new Promise((resolve) =>
          item.on("changed", (fields) => resolve(fields)),
        );
        await new Promise((resolve) => item.once("initialized", resolve));
        await invoke(node, {
          command: "raiseEvent",
          sourceNodeId: "i=2253",
          message: "anonymous event",
          severity: 300,
        });
        const fields = await Promise.race([
          received,
          new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
        ]);
        await subscription.terminate();
        expect(fields, "no event within 5 s").to.not.equal(null);
        expect(fields[0].value.text).to.equal("anonymous event");
      });
    });

    it("lets a read user read but not write", async function () {
      await withSession(url, viewer, async (session) => {
        const value = await session.read({ nodeId: ids.variableId });
        expect(value.statusCode.name).to.equal("Good");
        const write = await writeValue(session, ids.variableId, 3);
        expect(write.name).to.equal("BadUserAccessDenied");
      });
    });

    it("lets a read/write user write and call", async function () {
      await withSession(url, operator, async (session) => {
        const write = await writeValue(session, ids.variableId, 4.25);
        expect(write.name).to.equal("Good");
        const value = await session.read({ nodeId: ids.variableId });
        expect(value.value.value).to.equal(4.25);
        const result = await callMethod(session, ids);
        expect(result.statusCode.name).to.equal("Good");
      });
    });

    it("refuses a wrong password and an unknown user", async function () {
      for (const identity of [
        { ...operator, password: "wrong" },
        { ...operator, userName: "nobody" },
      ]) {
        let error = null;
        await withSession(url, identity, () => null).catch((e) => {
          error = e;
        });
        expect(error, identity.userName).to.be.an("error");
        expect(error.message).to.match(/BadUserAccessDenied|BadIdentityToken/);
      }
    });

    it("rejects an unknown client certificate until it is trusted in the dialog", async function () {
      const clientPki = path.join(tmp, "client-pki");
      const clientCm = pki.getCertificateManager(clientPki, {
        adoptFrom: null,
      });
      // The client in turn has to trust the server.
      await pki.trustCertificateFile(
        clientCm,
        pki.ownCertificateFile(
          pki.serverPkiFolder(path.join(tmp, "userdir")),
          "server",
        ),
      );
      const secure = {
        securityMode: MessageSecurityMode.SignAndEncrypt,
        securityPolicy: SecurityPolicy.Basic256Sha256,
        clientCertificateManager: clientCm,
        applicationName: "SecurityTestClient",
      };

      let error = null;
      await withSession(url, undefined, () => null, secure).catch((e) => {
        error = e;
      });
      expect(error, "unknown client certificate accepted").to.be.an("error");

      const listed = await call(RED, "GET", "/opcua-server/client-certs");
      expect(listed.status).to.equal(200);
      expect(listed.body.rejected).to.have.length(1);
      const trusted = await call(
        RED,
        "POST",
        "/opcua-server/client-certs/trust",
        {
          thumbprint: listed.body.rejected[0].thumbprint,
        },
      );
      expect(trusted.status).to.equal(200);

      const value = await withSession(
        url,
        operator,
        (session) => session.read({ nodeId: ids.variableId }),
        secure,
      );
      expect(value.statusCode.name).to.equal("Good");
    });

    it("shows the server certificate in the dialog", async function () {
      const own = await call(RED, "GET", "/opcua-server/server-cert");
      expect(own.status).to.equal(200);
      expect(own.body.applicationUri).to.match(/^urn:/);
      expect(own.body.pem).to.include("BEGIN CERTIFICATE");
    });

    it("hashes a password for the dialog and refuses an empty one", async function () {
      const ok = await call(RED, "POST", "/opcua-server/hash-password", {
        password: "pw",
      });
      expect(ok.status).to.equal(200);
      expect(ok.body.hash).to.match(/^scrypt\$16384\$8\$1\$/);
      expect(ok.body.hash).to.not.include("pw$");
      const empty = await call(RED, "POST", "/opcua-server/hash-password", {
        password: "",
      });
      expect(empty.status).to.equal(400);
    });
  });

  describe("anonymous off, None off", function () {
    let node;
    const url = `opc.tcp://localhost:${PORT_LOCKED}/UA/NodeRED`;

    before(async function () {
      node = await startServer(RED, {
        port: PORT_LOCKED,
        serverName: "LockedTest",
        anonymousAccess: "off",
        securityNone: false,
        securitySign: true,
        securitySignAndEncrypt: true,
        credentials: { users: "[]" },
      });
    });

    after(() => stopServer(node));

    it("offers neither the None mode nor anonymous login", async function () {
      const client = OPCUAClient.create({ endpointMustExist: false });
      await client.connect(url);
      const endpoints = await client.getEndpoints();
      await client.disconnect();
      const modes = new Set(endpoints.map((e) => e.securityMode));
      expect(modes.has(MessageSecurityMode.None)).to.equal(false);
      expect(modes.has(MessageSecurityMode.SignAndEncrypt)).to.equal(true);
      const tokens = endpoints.flatMap((e) =>
        (e.userIdentityTokens || []).map((t) => t.tokenType),
      );
      expect(tokens).to.not.include(UserTokenType.Anonymous);
      expect(tokens).to.not.include(UserTokenType.Certificate);
      expect(tokens).to.include(UserTokenType.UserName);
    });
  });

  describe("a server node configured before these settings", function () {
    let node;
    let ids;
    const url = `opc.tcp://localhost:${PORT_LEGACY}/UA/NodeRED`;

    before(async function () {
      node = await startServer(RED, {
        port: PORT_LEGACY,
        serverName: "LegacyTest",
      });
      ids = await buildAddressSpace(node);
    });

    after(() => stopServer(node));

    it("keeps anonymous write access, with a warning", async function () {
      expect(node.warn.calledWithMatch(/Anonymous clients may write/)).to.equal(
        true,
      );
      await withSession(url, undefined, async (session) => {
        const write = await writeValue(session, ids.variableId, 7);
        expect(write).to.equal(StatusCodes.Good);
      });
    });
  });
});
