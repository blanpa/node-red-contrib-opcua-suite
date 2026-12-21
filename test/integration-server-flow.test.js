"use strict";

/**
 * Integration: what clients do on the embedded server reaches the flow
 * (lib/server-flow-bridge.js) — writes, method calls the flow answers, and
 * array variables. A real node-opcua server runs through the Node-RED
 * node; real clients write and call.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const sinon = require("sinon");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  OPCUAClient,
  UserTokenType,
  DataType,
  Variant,
  VariantArrayType,
  AttributeIds,
} = require("node-opcua");
const pki = require("../lib/opcua-pki");
const { hashPassword } = require("../lib/server-security");

const PORT = testPort("integration-server-flow");
const URL = `opc.tcp://localhost:${PORT}/UA/NodeRED`;

function createRED(userDir) {
  const types = {};
  return {
    settings: { userDir },
    httpAdmin: { get: () => {}, post: () => {} },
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
        // Second output: client activity.
        node.activity = [];
        node.send = (msgs) => {
          if (Array.isArray(msgs) && msgs[1]) node.activity.push(msgs[1]);
        };
      },
      registerType(name, ctor, opts) {
        types[name] = { constructor: ctor, opts };
      },
      _types: types,
    },
  };
}

/** Delivers a command; resolves { msg, error } once done() ran. */
function input(node, msg) {
  return new Promise((resolve) => {
    node._events.input[0](
      msg,
      () => {},
      (error) => resolve({ msg, error: error || null }),
    );
  });
}

async function command(node, msg) {
  const { error } = await input(node, msg);
  expect(error, msg.command).to.equal(null);
  return msg;
}

async function withSession(identity, fn) {
  const client = OPCUAClient.create({
    endpointMustExist: false,
    connectionStrategy: { maxRetry: 0 },
  });
  await client.connect(URL);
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

const write = (session, nodeId, variant, indexRange) =>
  session.write({
    nodeId,
    attributeId: AttributeIds.Value,
    ...(indexRange ? { indexRange } : {}),
    value: { value: variant },
  });

async function waitFor(predicate, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return predicate();
}

describe("opcua-server: client writes and method calls in the flow (integration)", function () {
  this.timeout(60000);

  const operator = {
    type: UserTokenType.UserName,
    userName: "op",
    password: "op-secret",
  };
  let tmp;
  let node;
  let ids;

  before(async function () {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opcua-server-flow-"));
    const userDir = path.join(tmp, "userdir");
    fs.mkdirSync(pki.serverPkiFolder(userDir), { recursive: true });
    const RED = createRED(userDir);
    const p = path.resolve(__dirname, "..", "nodes", "opcua-server.js");
    delete require.cache[require.resolve(p)];
    require(p)(RED);

    node = {};
    RED.nodes._types["opcua-server"].constructor.call(node, {
      port: PORT,
      serverName: "FlowTest",
      anonymousAccess: "readwrite",
      methodTimeout: 800,
      credentials: {
        users: JSON.stringify([
          {
            name: "op",
            role: "readwrite",
            hash: await hashPassword("op-secret"),
          },
        ]),
      },
    });
    for (let i = 0; i < 400 && !node.server; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(node.server, "server failed to start").to.exist;

    const setpoint = await command(node, {
      command: "addVariable",
      variableName: "Setpoint",
      datatype: "Double",
      initialValue: 1.5,
    });
    const profile = await command(node, {
      command: "addVariable",
      variableName: "Profile",
      datatype: "Double",
      initialValue: [1, 2, 3],
    });
    const names = await command(node, {
      command: "addVariable",
      variableName: "Names",
      datatype: "String",
      arrayType: "Array",
    });
    const machine = await command(node, {
      command: "addObject",
      objectName: "Machine",
    });
    const add = await command(node, {
      command: "addMethod",
      methodName: "Add",
      parentNodeId: machine.nodeId,
      handler: "flow",
      inputArguments: [
        { name: "a", dataType: "Double" },
        { name: "b", dataType: "Double" },
      ],
      outputArguments: [{ name: "sum", dataType: "Double" }],
    });
    const reset = await command(node, {
      command: "addMethod",
      methodName: "Reset",
      parentNodeId: machine.nodeId,
    });
    ids = {
      setpoint: setpoint.nodeId,
      profile: profile.nodeId,
      names: names.nodeId,
      machine: machine.nodeId,
      add: add.nodeId,
      reset: reset.nodeId,
    };
    expect(add.handler).to.equal("flow");
    expect(profile.arrayType).to.equal("Array");
  });

  after(async function () {
    const close = node && node._events.close && node._events.close[0];
    if (close) await new Promise((resolve) => close(false, resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  beforeEach(function () {
    node.activity.length = 0;
  });

  const writes = () => node.activity.filter((m) => m.topic === "write");
  const calls = () => node.activity.filter((m) => m.topic === "call");

  it("reports a client write with value, type and user", async function () {
    await withSession(operator, async (session) => {
      const status = await write(
        session,
        ids.setpoint,
        new Variant({ dataType: DataType.Double, value: 42.5 }),
      );
      expect(status.name).to.equal("Good");
    });
    expect(await waitFor(() => writes().length === 1)).to.equal(true);
    expect(writes()[0]).to.include({
      nodeId: ids.setpoint,
      browseName: "Setpoint",
      payload: 42.5,
      dataType: "Double",
      user: "op",
    });
    expect(writes()[0].sourceTimestamp).to.be.instanceOf(Date);

    await withSession(undefined, (session) =>
      write(
        session,
        ids.setpoint,
        new Variant({ dataType: DataType.Double, value: 7 }),
      ),
    );
    expect(await waitFor(() => writes().length === 2)).to.equal(true);
    expect(writes()[1]).to.include({ payload: 7, user: "anonymous" });
  });

  it("does not report refused writes or values the flow sets", async function () {
    await withSession(operator, async (session) => {
      const status = await write(
        session,
        ids.setpoint,
        new Variant({ dataType: DataType.String, value: "x" }),
      );
      expect(status.name).to.equal("BadTypeMismatch");
    });
    await command(node, {
      command: "setValue",
      nodeId: ids.setpoint,
      payload: 3,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(writes()).to.have.length(0);
  });

  it("keeps arrays: initial values, an empty array, and a write to a range", async function () {
    await withSession(operator, async (session) => {
      const [profile, names] = await session.read([
        { nodeId: ids.profile, attributeId: AttributeIds.Value },
        { nodeId: ids.names, attributeId: AttributeIds.Value },
      ]);
      expect(profile.value.arrayType).to.equal(VariantArrayType.Array);
      expect(Array.from(profile.value.value)).to.deep.equal([1, 2, 3]);
      expect(names.value.arrayType).to.equal(VariantArrayType.Array);
      expect(names.value.value).to.deep.equal([]);
      const status = await write(
        session,
        ids.profile,
        new Variant({
          dataType: DataType.Double,
          arrayType: VariantArrayType.Array,
          value: [9],
        }),
        "1",
      );
      expect(status.name).to.equal("Good");
      const after = await session.read({ nodeId: ids.profile });
      expect(Array.from(after.value.value)).to.deep.equal([1, 9, 3]);
    });
    expect(await waitFor(() => writes().length === 1)).to.equal(true);
    // The whole array after the write, and the part that was written.
    expect(writes()[0]).to.deep.include({
      payload: [1, 9, 3],
      indexRange: "1",
    });

    await command(node, {
      command: "setValue",
      nodeId: ids.profile,
      payload: [4, 5],
    });
    await withSession(undefined, async (session) => {
      const value = await session.read({ nodeId: ids.profile });
      expect(Array.from(value.value.value)).to.deep.equal([4, 5]);
    });
  });

  it("lets the flow answer a method call", async function () {
    // The flow: add the inputs and send the message back.
    const answering = setInterval(() => {
      for (const msg of calls().splice(0)) {
        node.activity.splice(node.activity.indexOf(msg), 1);
        expect(msg.command).to.equal("methodResult");
        msg.payload = msg.payload[0] + msg.payload[1];
        input(node, msg);
        answered.push(msg);
      }
    }, 10);
    const answered = [];
    try {
      const result = await withSession(operator, (session) =>
        session.call({
          objectId: ids.machine,
          methodId: ids.add,
          inputArguments: [
            new Variant({ dataType: DataType.Double, value: 2 }),
            new Variant({ dataType: DataType.Double, value: 3.5 }),
          ],
        }),
      );
      expect(result.statusCode.name).to.equal("Good");
      expect(result.outputArguments[0].value).to.equal(5.5);
    } finally {
      clearInterval(answering);
    }
    expect(answered).to.have.length(1);
    expect(answered[0]).to.include({
      methodName: "Add",
      nodeId: ids.add,
      objectId: ids.machine,
      user: "op",
    });
    expect(answered[0].callId).to.be.a("string");
    expect(answered[0].inputArguments).to.deep.equal([
      { name: "a", dataType: "Double", value: 2 },
      { name: "b", dataType: "Double", value: 3.5 },
    ]);
  });

  /** Calls Add once; `answer(msg)` plays the flow. */
  async function callAdd(answer) {
    const pending = withSession(operator, (session) =>
      session.call({
        objectId: ids.machine,
        methodId: ids.add,
        inputArguments: [
          new Variant({ dataType: DataType.Double, value: 1 }),
          new Variant({ dataType: DataType.Double, value: 1 }),
        ],
      }),
    );
    expect(await waitFor(() => calls().length === 1)).to.equal(true);
    const flowResult = answer ? await answer(calls()[0]) : null;
    return { result: await pending, flowResult };
  }

  it("answers with the status the flow gives", async function () {
    const { result } = await callAdd(async (msg) => {
      msg.statusCode = "BadInvalidArgument";
      return input(node, msg);
    });
    expect(result.statusCode.name).to.equal("BadInvalidArgument");
    expect(result.outputArguments || []).to.have.length(0);
  });

  it("refuses an unusable answer: the client gets BadInternalError, the flow an error", async function () {
    const { result, flowResult } = await callAdd(async (msg) => {
      msg.payload = [1, 2];
      return input(node, msg);
    });
    expect(result.statusCode.name).to.equal("BadInternalError");
    expect(flowResult.error.message).to.match(/1 output argument/);
  });

  it("answers BadTimeout without an answer, and refuses a late one", async function () {
    const started = Date.now();
    const { result } = await callAdd(null);
    expect(result.statusCode.name).to.equal("BadTimeout");
    expect(Date.now() - started).to.be.within(700, 5000);
    expect(node.warn.calledWithMatch(/no "methodResult"/)).to.equal(true);
    const late = await input(node, { ...calls()[0], payload: 2 });
    expect(late.error.message).to.match(/No method call .* is waiting/);
  });

  it("reports a call of a method the flow does not answer", async function () {
    const result = await withSession(operator, (session) =>
      session.call({ objectId: ids.machine, methodId: ids.reset }),
    );
    expect(result.statusCode.name).to.equal("Good");
    expect(await waitFor(() => calls().length === 1)).to.equal(true);
    expect(calls()[0]).to.include({
      methodName: "Reset",
      statusCode: "Good",
      user: "op",
    });
    expect(calls()[0]).to.not.have.property("callId");
  });

  it("refuses an unknown msg.handler", async function () {
    const { error } = await input(node, {
      command: "addMethod",
      methodName: "Bad",
      parentNodeId: ids.machine,
      handler: "flows",
    });
    expect(error.message).to.match(/Unknown msg\.handler/);
  });
});
