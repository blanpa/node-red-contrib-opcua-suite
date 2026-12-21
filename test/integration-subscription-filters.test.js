"use strict";

/**
 * Integration test: DataChangeFilter, SetMonitoringMode and SetTriggering
 * through the real opcua-client node against a node-opcua server.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const { OPCUAServer, DataType, Variant } = require("node-opcua");
const {
  createRED,
  loadNode,
  makeNode,
  closeNode,
  sleep,
  waitFor,
} = require("./helpers/live-node-harness");

const PORT = testPort("integration-subscription-filters");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/FilterTest`;

describe("Integration: subscription filters, monitoring mode, triggering", function () {
  this.timeout(60000);

  let server;
  let vars;
  let nodes;

  const set = (name, value) =>
    vars[name].setValueFromSource(
      new Variant({ dataType: DataType.Double, value }),
    );
  const values = (nodeId) =>
    nodes.client.sent
      .filter(
        (m) =>
          m.operation === "subscribe" &&
          m.nodeId === nodeId &&
          m.payload !== "Subscribed",
      )
      .map((m) => m.payload);
  async function call(msg) {
    const before = nodes.client.sent.length;
    let error;
    await new Promise((resolve) =>
      nodes.client._events.input[0](
        msg,
        (m) => nodes.client.sent.push(m),
        (e) => {
          error = e;
          resolve();
        },
      ),
    );
    return { error, out: nodes.client.sent.slice(before) };
  }

  before(async function () {
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/FilterTest",
      allowAnonymous: true,
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    const ns = addressSpace.getOwnNamespace();
    const folder = addressSpace.rootFolder.objects;
    const plain = (name) =>
      ns.addVariable({
        organizedBy: folder,
        browseName: name,
        nodeId: `s=${name}`,
        dataType: DataType.Double,
        value: new Variant({ dataType: DataType.Double, value: 0 }),
      });
    vars = {
      Plain: plain("Plain"),
      Mode: plain("Mode"),
      A: plain("A"),
      B: plain("B"),
      Analog: ns.addAnalogDataItem({
        organizedBy: folder,
        browseName: "Analog",
        nodeId: "s=Analog",
        dataType: "Double",
        engineeringUnitsRange: { low: 0, high: 200 },
        value: new Variant({ dataType: DataType.Double, value: 0 }),
      }),
    };
    await server.start();

    const RED = createRED();
    loadNode(RED, "opcua-endpoint.js");
    loadNode(RED, "opcua-client.js");
    const endpoint = makeNode(RED, "opcua-endpoint", {
      id: "ep",
      endpointUrl: ENDPOINT,
    });
    const client = makeNode(RED, "opcua-client", { id: "cl", endpoint: "ep" });
    nodes = { endpoint, client };
  });

  after(async function () {
    if (nodes) {
      await closeNode(nodes.client);
      await closeNode(nodes.endpoint);
    }
    if (server) await server.shutdown(0);
  });

  async function steps(name, list) {
    for (const v of list) {
      set(name, v);
      await sleep(250);
    }
  }

  it("an absolute deadband reports only changes larger than it", async function () {
    const { error } = await call({
      operation: "subscribe",
      topic: "ns=1;s=Plain",
      interval: 50,
      deadband: 5,
    });
    expect(error).to.equal(undefined);
    await steps("Plain", [1, 2, 10, 11, 20]);
    expect(values("ns=1;s=Plain")).to.deep.equal([0, 10, 20]);
  });

  it("a percent deadband uses the EURange of the variable", async function () {
    // 10 % of 0..200 = 20
    const { error } = await call({
      operation: "subscribe",
      topic: "ns=1;s=Analog",
      interval: 50,
      deadband: 10,
      deadbandType: "percent",
    });
    expect(error).to.equal(undefined);
    await steps("Analog", [15, 30, 45, 60]);
    expect(values("ns=1;s=Analog")).to.deep.equal([0, 30, 60]);
  });

  it("reports a filter the server refuses as an error", async function () {
    const { error, out } = await call({
      operation: "subscribe",
      topic: "ns=1;s=Mode",
      deadband: 10,
      deadbandType: "percent", // Mode has no EURange
    });
    expect(error && error.message).to.match(
      /Subscription of ns=1;s=Mode refused by the server: Bad/,
    );
    expect(out[0].payload).to.not.equal("Subscribed");
  });

  it("rejects a malformed filter before asking the server", async function () {
    const { error } = await call({
      operation: "subscribe",
      topic: "ns=1;s=Mode",
      deadband: -1,
    });
    expect(error.message).to.match(/deadband must be a number >= 0/);
  });

  it("disabled stops reporting, reporting resumes it", async function () {
    await call({ operation: "subscribe", topic: "ns=1;s=Mode", interval: 50 });
    await waitFor(() => values("ns=1;s=Mode").length === 1, 3000);
    const { error } = await call({
      operation: "setmonitoringmode",
      topic: "ns=1;s=Mode",
      monitoringMode: "disabled",
    });
    expect(error).to.equal(undefined);
    await steps("Mode", [1, 2]);
    expect(values("ns=1;s=Mode")).to.deep.equal([0]);
    await call({
      operation: "setmonitoringmode",
      topic: "ns=1;s=Mode",
      monitoringMode: "reporting",
    });
    expect(
      await waitFor(() => values("ns=1;s=Mode").includes(2), 3000),
    ).to.equal(true);
  });

  it("a triggered item reports only when its trigger reports", async function () {
    await call({ operation: "subscribe", topic: "ns=1;s=A", interval: 50 });
    await call({ operation: "subscribe", topic: "ns=1;s=B", interval: 50 });
    await waitFor(
      () => values("ns=1;s=A").length && values("ns=1;s=B").length,
      3000,
    );
    await call({
      operation: "setmonitoringmode",
      topic: "ns=1;s=B",
      monitoringMode: "sampling",
    });
    const { error } = await call({
      operation: "settriggering",
      topic: "ns=1;s=A",
      links: ["ns=1;s=B"],
    });
    expect(error).to.equal(undefined);
    await steps("B", [5]);
    expect(values("ns=1;s=B")).to.deep.equal([0]);
    set("A", 1);
    expect(await waitFor(() => values("ns=1;s=B").includes(5), 3000)).to.equal(
      true,
    );
    expect(values("ns=1;s=A")).to.include(1);
  });

  it("keeps the deadband after a reconnect", async function () {
    const sub = (await call({ operation: "unsubscribe", topic: "ns=1;s=A" }))
      .error;
    expect(sub).to.equal(undefined);
    // the remembered options of Plain carry the filter
    const before = values("ns=1;s=Plain").length;
    nodes.endpoint.getSharedManager().emit("session_recreated");
    await sleep(300);
    await steps("Plain", [22, 40]);
    const after = values("ns=1;s=Plain").slice(before);
    expect(after).to.not.include(22);
    expect(after).to.include(40);
  });
});
