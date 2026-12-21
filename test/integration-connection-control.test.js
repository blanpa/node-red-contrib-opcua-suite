"use strict";

/**
 * Integration: msg.operation "connect" / "disconnect" / "reconnect" on the
 * opcua-client node switch the endpoint's shared connection, against a real
 * in-process OPC UA server.
 *
 * Switched off, the connection must stay down for every node on the
 * endpoint: no background reconnect, and no operation that brings it back
 * by the way. Switched on again, subscriptions resume without a new
 * subscribe message.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const { OPCUAServer, Variant, DataType } = require("node-opcua");
const {
  createRED,
  loadNode,
  makeNode,
  closeNode,
  input,
  sleep,
  waitFor,
} = require("./helpers/live-node-harness");

const PORT = testPort("integration-connection-control");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/ControlTest`;

describe("Integration: switching the connection from the flow", function () {
  this.timeout(60000);

  let server;
  let counter = 0;
  let tick;

  before(async function () {
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/ControlTest",
      allowAnonymous: true,
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    const variable = addressSpace.getOwnNamespace().addVariable({
      organizedBy: addressSpace.rootFolder.objects,
      browseName: "Counter",
      nodeId: "s=Counter",
      dataType: DataType.Int32,
      minimumSamplingInterval: 100,
    });
    tick = setInterval(
      () =>
        variable.setValueFromSource(
          new Variant({ dataType: DataType.Int32, value: ++counter }),
        ),
      100,
    );
    await server.start();
  });

  after(async function () {
    clearInterval(tick);
    await server.shutdown(0);
  });

  const sessions = () => server.currentSessionCount;
  const last = (node) => node.sent[node.sent.length - 1];
  const values = (node) =>
    node.sent.filter(
      (m) => m.operation === "subscribe" && typeof m.payload === "number",
    );

  let nodes;
  function deploy(endpointConfig = {}) {
    const RED = createRED();
    loadNode(RED, "opcua-endpoint.js");
    loadNode(RED, "opcua-client.js");
    const endpoint = makeNode(RED, "opcua-endpoint", {
      id: "ep",
      endpointUrl: ENDPOINT,
      securityMode: "None",
      securityPolicy: "None",
      // Short, so a background reconnect would show within the test.
      reconnectDelay: 500,
      ...endpointConfig,
    });
    const a = makeNode(RED, "opcua-client", { id: "a", endpoint: "ep" });
    const b = makeNode(RED, "opcua-client", { id: "b", endpoint: "ep" });
    nodes = [a, b, endpoint];
    return { RED, endpoint, a, b };
  }

  afterEach(async function () {
    for (const node of nodes || []) await closeNode(node);
    nodes = null;
    await waitFor(() => sessions() === 0, 5000);
  });

  it("disconnect closes the connection for every node and keeps it closed", async function () {
    const { a, b } = deploy();
    await input(a, { topic: "ns=1;s=Counter", operation: "subscribe" });
    expect(await waitFor(() => values(a).length >= 2, 10000)).to.equal(true);
    expect(sessions()).to.equal(1);

    await input(b, { operation: "disconnect" });
    expect(last(b).payload).to.equal("disconnected");
    expect(last(b).error).to.equal(undefined);
    expect(await waitFor(() => sessions() === 0, 5000)).to.equal(true);
    for (const node of [a, b]) {
      expect(node._status).to.deep.include({ text: "switched off" });
    }

    // Well past the 500 ms reconnect delay: nothing comes back by itself.
    const seen = values(a).length;
    await sleep(3000);
    expect(sessions()).to.equal(0);
    expect(values(a).length).to.equal(seen);
  });

  it("refuses operations at once with SWITCHED_OFF while switched off", async function () {
    const { a } = deploy();
    await input(a, { topic: "ns=1;s=Counter", operation: "read" });
    expect(last(a).error).to.equal(undefined);
    await input(a, { operation: "disconnect" });

    const started = Date.now();
    await input(a, { topic: "ns=1;s=Counter", operation: "read" });
    expect(Date.now() - started).to.be.below(1000);
    expect(last(a).error.code).to.equal("SWITCHED_OFF");
    expect(last(a).error.message).to.match(/msg\.operation "connect"/);
    expect(a._status).to.deep.include({ fill: "grey" });
    expect(sessions()).to.equal(0);
  });

  it("connect switches it on again and subscriptions resume", async function () {
    const { a, b } = deploy();
    await input(a, { topic: "ns=1;s=Counter", operation: "subscribe" });
    expect(await waitFor(() => values(a).length >= 2, 10000)).to.equal(true);
    await input(a, { operation: "disconnect" });
    await sleep(500);
    const seen = values(a).length;

    await input(b, { operation: "connect" });
    expect(last(b).payload).to.equal("connected");
    expect(last(b).error).to.equal(undefined);
    expect(sessions()).to.equal(1);
    expect(await waitFor(() => values(a).length >= seen + 3, 10000)).to.equal(
      true,
      "the subscription of node a did not resume",
    );
    expect(a._status).to.deep.include({ fill: "green" });

    await input(b, { topic: "ns=1;s=Counter", operation: "read" });
    expect(last(b).error).to.equal(undefined);
    expect(last(b).payload).to.be.a("number");
  });

  it("reconnect replaces the session, also when switched off", async function () {
    const { a } = deploy();
    await input(a, { topic: "ns=1;s=Counter", operation: "subscribe" });
    expect(await waitFor(() => values(a).length >= 2, 10000)).to.equal(true);
    const before = a.clientManager.session.sessionId.toString();

    await input(a, { operation: "reconnect" });
    expect(last(a).payload).to.equal("connected");
    const after = a.clientManager.session.sessionId.toString();
    expect(after).to.not.equal(before);
    expect(await waitFor(() => sessions() === 1, 5000)).to.equal(true);
    const seen = values(a).length;
    expect(await waitFor(() => values(a).length >= seen + 3, 10000)).to.equal(
      true,
    );

    await input(a, { operation: "disconnect" });
    await input(a, { operation: "reconnect" });
    expect(last(a).payload).to.equal("connected");
    expect(sessions()).to.equal(1);
  });

  it("a node deployed while switched off stays off", async function () {
    const { RED, a } = deploy();
    await input(a, { operation: "connect" });
    await input(a, { operation: "disconnect" });
    const c = makeNode(RED, "opcua-client", { id: "c", endpoint: "ep" });
    nodes.unshift(c);
    expect(c._status).to.deep.include({ text: "switched off" });
    await sleep(1500);
    expect(sessions()).to.equal(0);
  });

  it("status reports the connection without connecting", async function () {
    const { a } = deploy();
    await input(a, { topic: "ns=1;s=Counter", operation: "read" });
    await input(a, { operation: "status" });
    let status = last(a).payload;
    expect(last(a).error).to.equal(undefined);
    expect(status).to.include({
      state: "connected",
      endpointUrl: ENDPOINT,
      securityMode: "None",
      reconnects: 0,
      lastError: null,
    });
    expect(status.sessionId).to.be.a("string");
    expect(status.connectedAt).to.be.instanceOf(Date);
    expect(status.server.state).to.equal("Running");
    expect(status.server.currentTime).to.be.instanceOf(Date);
    expect(status.requests).to.include({ inFlight: 0, waiting: 0 });
    expect(status.requests.limit).to.be.above(0);
    expect(status.requests.latencyMs).to.be.a("number");

    await input(a, { operation: "reconnect" });
    await input(a, { operation: "status" });
    expect(last(a).payload.reconnects).to.equal(1);

    await input(a, { operation: "disconnect" });
    await input(a, { operation: "status" });
    status = last(a).payload;
    expect(status).to.include({ state: "switched off", sessionId: null });
    expect(status.server).to.equal(null);
    expect(a._status).to.deep.include({ text: "switched off" });
    await sleep(500);
    expect(sessions()).to.equal(0);
  });

  it("status of an unreachable server says connecting, with the error", async function () {
    const RED = createRED();
    loadNode(RED, "opcua-endpoint.js");
    loadNode(RED, "opcua-client.js");
    const endpoint = makeNode(RED, "opcua-endpoint", {
      id: "ep",
      endpointUrl: "opc.tcp://localhost:1/UA/Nowhere",
      securityMode: "None",
      securityPolicy: "None",
      maxReconnectAttempts: 0,
      reconnectDelay: 500,
    });
    const a = makeNode(RED, "opcua-client", { id: "a", endpoint: "ep" });
    nodes = [a, endpoint];
    expect(
      await waitFor(() => a.clientManager._lastError !== null, 10000),
    ).to.equal(true);
    await input(a, { operation: "status" });
    const status = last(a).payload;
    expect(["connecting", "disconnected"]).to.include(status.state);
    expect(status.lastError.message).to.be.a("string").and.not.equal("");
    expect(status.lastError.time).to.be.instanceOf(Date);
    expect(status.server).to.equal(null);
  });

  it("switches every connection of a pool", async function () {
    const { a } = deploy({ poolSize: 2 });
    await input(a, { operation: "connect" });
    expect(await waitFor(() => sessions() === 2, 10000)).to.equal(true);

    await input(a, { operation: "disconnect" });
    expect(await waitFor(() => sessions() === 0, 5000)).to.equal(true);
    await sleep(1500);
    expect(sessions()).to.equal(0);

    await input(a, { operation: "connect" });
    expect(await waitFor(() => sessions() === 2, 10000)).to.equal(true);
    await input(a, { operation: "status" });
    expect(last(a).payload.pool).to.deep.equal({ size: 2, connected: 2 });
  });
});
