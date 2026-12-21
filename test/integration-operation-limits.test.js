"use strict";

/**
 * Integration test: batch reads and writes larger than the server's
 * OperationLimits (MaxNodesPerRead / MaxNodesPerWrite).
 *
 * A server answers a request with more operations than it allows with
 * BadTooManyOperations, so a readmultiple of 3000 items against a PLC that
 * takes 2500 per request failed as a whole. The manager now splits the
 * request into slices the server accepts and returns the results in order.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const {
  OPCUAServer,
  DataType,
  MessageSecurityMode,
  SecurityPolicy,
  AttributeIds,
  resolveNodeId,
} = require("node-opcua");

const OpcUaClientManager = require("../lib/opcua-client-manager");

const PORT = testPort("integration-operation-limits");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/LimitTest`;
const MAX_READ = 10;
const MAX_WRITE = 4;
const COUNT = 25;

describe("Integration: server operation limits", function () {
  this.timeout(60000);

  let server;
  let mgr;
  const ids = Array.from({ length: COUNT }, (_, i) => `ns=1;s=Limit${i}`);

  before(async function () {
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/LimitTest",
      securityModes: [MessageSecurityMode.None],
      securityPolicies: [SecurityPolicy.None],
      allowAnonymous: true,
      serverCapabilities: {
        operationLimits: {
          maxNodesPerRead: MAX_READ,
          maxNodesPerWrite: MAX_WRITE,
        },
      },
    });
    await server.initialize();
    const ns = server.engine.addressSpace.getOwnNamespace();
    const objects = server.engine.addressSpace.rootFolder.objects;
    ids.forEach((id, i) => {
      ns.addVariable({
        organizedBy: objects,
        browseName: `Limit${i}`,
        nodeId: `s=Limit${i}`,
        dataType: "Int32",
        accessLevel: "CurrentRead | CurrentWrite",
        userAccessLevel: "CurrentRead | CurrentWrite",
        value: { dataType: DataType.Int32, value: i },
      });
    });
    await server.start();

    mgr = new OpcUaClientManager({
      endpointUrl: ENDPOINT,
      operationTimeout: 10000,
      maxReconnectAttempts: 0,
    });
    await mgr.connect();
  });

  after(async function () {
    if (mgr) await mgr.disconnect();
    if (server) await server.shutdown();
  });

  it("the server really refuses an unsplit request (test precondition)", async function () {
    let error = null;
    try {
      await mgr.session.read(
        ids.map((id) => ({
          nodeId: resolveNodeId(id),
          attributeId: AttributeIds.Value,
        })),
      );
    } catch (e) {
      error = e;
    }
    expect(error && error.message).to.match(/BadTooManyOperations/);
  });

  it("reads more items than MaxNodesPerRead, in order", async function () {
    const results = await mgr.readMultiple(ids);
    expect(results).to.have.length(COUNT);
    results.forEach((r, i) => {
      expect(r.nodeId).to.equal(ids[i]);
      expect(r.statusCode).to.match(/^Good/);
      expect(r.value).to.equal(i);
    });
  });

  it("writes more items than MaxNodesPerWrite, in order", async function () {
    const items = ids.map((nodeId, i) => ({
      nodeId,
      value: 1000 + i,
      datatype: "Int32",
    }));
    const results = await mgr.writeMultiple(items);
    expect(results).to.have.length(COUNT);
    results.forEach((r, i) => {
      expect(r.nodeId).to.equal(ids[i]);
      expect(r.statusCode).to.match(/^Good/);
    });
    const back = await mgr.readMultiple(ids);
    expect(back.map((r) => r.value)).to.deep.equal(ids.map((_, i) => 1000 + i));
  });

  it("reads the limits once per session", async function () {
    const first = mgr._getOperationLimits();
    expect(mgr._getOperationLimits()).to.equal(first);
    expect(await first).to.deep.equal({
      maxNodesPerRead: MAX_READ,
      maxNodesPerWrite: MAX_WRITE,
    });
  });

  it("tells the server how long it waits (timeoutHint)", async function () {
    // The operation timeout is 10000 ms: the server may drop a request after
    // 11 s, when this client no longer waits for the answer.
    const hints = [];
    const onRequest = (request) => {
      if (request.schema.name === "ReadRequest") {
        hints.push(request.requestHeader.timeoutHint);
      }
    };
    server.on("request", onRequest);
    try {
      await mgr.read(ids[0]);
    } finally {
      server.removeListener("request", onRequest);
    }
    expect(hints).to.not.be.empty;
    expect(hints.at(-1)).to.equal(11000);
  });
});
