"use strict";

const { expect } = require("chai");
const sinon = require("sinon");
const path = require("path");

// Reuses the lightweight RED/manager mock pattern from opcua-client-retry.test.js
function createRED(nodeOverrides) {
  const types = {};
  return {
    nodes: {
      createNode: function (node, config) {
        Object.assign(node, config);
        node._events = {};
        node.on = function (event, cb) {
          (node._events[event] = node._events[event] || []).push(cb);
        };
        node.status = sinon.stub();
        node.log = sinon.stub();
        node.warn = sinon.stub();
        node.error = sinon.stub();
      },
      registerType: function (name, ctor, opts) {
        types[name] = { constructor: ctor, opts };
      },
      getNode: function (id) {
        return nodeOverrides?.[id] || null;
      },
      _types: types,
    },
  };
}

function createMockEndpoint(mockMgr) {
  return {
    getSharedManager: sinon.stub().returns(mockMgr),
    releaseSharedManager: sinon.stub().resolves(),
    registerStatusCallback: sinon.stub(),
    unregisterStatusCallback: sinon.stub(),
  };
}

function loadClientNode(RED) {
  const p = path.resolve(__dirname, "..", "nodes", "opcua-client.js");
  delete require.cache[require.resolve(p)];
  require(p)(RED);
  return RED.nodes._types["opcua-client"].constructor;
}

describe("opcua-client write passthrough (arrayType / dataTypeNodeId)", function () {
  let mgr, RED, ctor;

  beforeEach(function () {
    mgr = {
      isConnected: true,
      connect: sinon.stub().resolves(),
      write: sinon.stub().resolves({ statusCode: "Good (0x00000000)" }),
      writeMultiple: sinon
        .stub()
        .resolves([{ nodeId: "ns=2;s=A", statusCode: "Good (0x00000000)" }]),
      _isConnectionLostError: () => false,
    };
    RED = createRED({ ep1: createMockEndpoint(mgr) });
    ctor = loadClientNode(RED);
  });

  async function fire(msg) {
    const node = {};
    ctor.call(node, { id: "c1", endpoint: "ep1" });
    const send = sinon.stub();
    const done = sinon.stub();
    await node._events["input"][0](msg, send, done);
    return { send, done };
  }

  it("forwards arrayType on a writemultiple item", async function () {
    await fire({
      operation: "writemultiple",
      items: [
        {
          nodeId: "ns=2;s=Arr",
          value: [1, 2, 3],
          datatype: "Int32",
          arrayType: "Array",
        },
      ],
    });
    const forwarded = mgr.writeMultiple.firstCall.args[0];
    expect(forwarded[0].arrayType).to.equal("Array");
    expect(forwarded[0].datatype).to.equal("Int32");
  });

  it("forwards dataTypeNodeId on an ExtensionObject writemultiple item", async function () {
    await fire({
      operation: "writemultiple",
      items: [
        {
          nodeId: "ns=2;s=Struct",
          value: { a: 1 },
          datatype: "ExtensionObject",
          dataTypeNodeId: "ns=2;i=3003",
        },
      ],
    });
    const forwarded = mgr.writeMultiple.firstCall.args[0];
    expect(forwarded[0].dataTypeNodeId).to.equal("ns=2;i=3003");
    expect(forwarded[0].datatype).to.equal("ExtensionObject");
  });

  it("forwards arrayType on a single write", async function () {
    await fire({
      operation: "write",
      topic: "ns=2;s=Arr",
      payload: [1, 2, 3],
      datatype: "Int32",
      arrayType: "Array",
    });
    // mgr.write(nodeId, value, datatype, dataTypeNodeId, arrayType)
    const args = mgr.write.firstCall.args;
    expect(args[2]).to.equal("Int32");
    expect(args[4]).to.equal("Array");
  });

  it("defaults arrayType/dataTypeNodeId to null when absent", async function () {
    await fire({
      operation: "writemultiple",
      items: [{ nodeId: "ns=2;s=Plain", value: 42, datatype: "Int32" }],
    });
    const forwarded = mgr.writeMultiple.firstCall.args[0];
    expect(forwarded[0].arrayType).to.equal(null);
    expect(forwarded[0].dataTypeNodeId).to.equal(null);
  });
});

describe("opcua-client write refused by the server", function () {
  let mgr, RED, ctor;

  beforeEach(function () {
    mgr = {
      isConnected: true,
      connect: sinon.stub().resolves(),
      write: sinon
        .stub()
        .resolves({ statusCode: "BadTypeMismatch (0x80740000)" }),
      writeMultiple: sinon.stub().resolves([
        { nodeId: "ns=2;s=A", value: 1, statusCode: "Good (0x00000000)" },
        {
          nodeId: "ns=2;s=B",
          value: 2,
          statusCode: "BadNotWritable (0x803b0000)",
        },
      ]),
      _isConnectionLostError: () => false,
    };
    RED = createRED({ ep1: createMockEndpoint(mgr) });
    ctor = loadClientNode(RED);
  });

  async function fire(msg) {
    const node = {};
    ctor.call(node, { id: "c1", endpoint: "ep1" });
    const send = sinon.stub();
    const done = sinon.stub();
    await node._events["input"][0](msg, send, done);
    return { send, done };
  }

  it("reports a single write with a Bad status as an error", async function () {
    const { send, done } = await fire({
      operation: "write",
      topic: "ns=2;s=Int",
      payload: "abc",
    });
    const err = done.firstCall.args[0];
    expect(err).to.be.an("error");
    expect(err.message).to.match(/ns=2;s=Int rejected: BadTypeMismatch/);
    const out = send.firstCall.args[0];
    expect(out.error.message).to.match(/BadTypeMismatch/);
    expect(out.statusCode).to.equal("BadTypeMismatch (0x80740000)");
    expect(out.payload).to.equal("abc");
  });

  it("reports a writemultiple with one refused item as an error and keeps every status", async function () {
    const { send, done } = await fire({
      operation: "writemultiple",
      items: [
        { nodeId: "ns=2;s=A", value: 1 },
        { nodeId: "ns=2;s=B", value: 2 },
      ],
    });
    expect(done.firstCall.args[0].message).to.match(
      /1 of 2 writes rejected \(first: ns=2;s=B: BadNotWritable/,
    );
    const out = send.firstCall.args[0];
    expect(out.operation).to.equal("writemultiple");
    expect(out.payload.map((r) => r.statusCode)).to.deep.equal([
      "Good (0x00000000)",
      "BadNotWritable (0x803b0000)",
    ]);
  });

  it("does not treat an Uncertain status as a refused write", async function () {
    mgr.write.resolves({ statusCode: "UncertainInitialValue (0x40920000)" });
    const { send, done } = await fire({
      operation: "write",
      topic: "ns=2;s=Int",
      payload: 1,
    });
    expect(done.firstCall.args).to.have.length(0);
    expect(send.firstCall.args[0].error).to.equal(undefined);
  });
});

describe("opcua-client on an overloaded server", function () {
  async function fire(readError) {
    const mgr = {
      isConnected: true,
      connect: sinon.stub().resolves(),
      read: sinon.stub().rejects(new Error(readError)),
      _isConnectionLostError: () => false,
    };
    const RED = createRED({ ep1: createMockEndpoint(mgr) });
    const ctor = loadClientNode(RED);
    const node = {};
    ctor.call(node, { id: "c1", endpoint: "ep1" });
    node.status = sinon.stub();
    node.error = sinon.stub();
    const send = sinon.stub();
    const done = sinon.stub();
    await node._events["input"][0](
      { operation: "read", topic: "ns=2;s=A" },
      send,
      done,
    );
    return { node, send, done, mgr };
  }

  it("marks a refused request as SERVER_BUSY with a yellow status", async function () {
    const { node, send, done, mgr } = await fire(
      "Error reading: Server busy: read not sent (2 requests in progress, 3 waiting, answers take about 2400 ms)",
    );
    expect(mgr.read.calledOnce).to.equal(true); // no retry, no reconnect
    expect(done.firstCall.args[0]).to.be.an("error");
    expect(send.firstCall.args[0].error.code).to.equal("SERVER_BUSY");
    expect(node.status.lastCall.args[0]).to.deep.include({
      fill: "yellow",
      text: "server busy",
    });
    expect(node.error.called).to.equal(false);
  });

  it("marks an unanswered request on a live connection as SERVER_SLOW", async function () {
    const { send } = await fire(
      "Error reading: No answer within 10000ms: read (the server is overloaded; the connection is kept)",
    );
    expect(send.firstCall.args[0].error.code).to.equal("SERVER_SLOW");
  });

  it("keeps other errors red", async function () {
    const { node, send } = await fire("Error reading: BadNodeIdUnknown");
    expect(send.firstCall.args[0].error.code).to.equal(undefined);
    expect(node.status.lastCall.args[0].fill).to.equal("red");
  });
});
