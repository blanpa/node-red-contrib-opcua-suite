"use strict";

/**
 * Integration test: a server that answers only 5 reads a second, polled
 * 50 times a second through the real client manager.
 *
 * Expected: the connection stays up (no reconnect), the reads the server can
 * handle come back in time, the rest fail fast with "Server busy" instead of
 * piling up on the server, no answer is older than the operation timeout, and
 * once the load stops reads are fast again.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const { OPCUAServer, DataType, Variant, StatusCodes } = require("node-opcua");
const OpcUaClientManager = require("../lib/opcua-client-manager");

const PORT = testPort("integration-overload");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/OverloadTest`;
const SERVICE_MS = 200; // one read at a time, 200 ms each: 5 reads/s
const TIMEOUT_MS = 2000;

describe("Integration: a server slower than the flow", function () {
  this.timeout(60000);

  let server;
  let mgr;
  let busyUntil = 0;

  before(async function () {
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/OverloadTest",
      allowAnonymous: true,
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    addressSpace.getOwnNamespace().addVariable({
      organizedBy: addressSpace.rootFolder.objects,
      browseName: "Slow",
      nodeId: "s=Slow",
      dataType: DataType.Int32,
      value: {
        // The server works on one read at a time.
        timestamped_get: undefined,
        refreshFunc(callback) {
          const start = Math.max(Date.now(), busyUntil);
          busyUntil = start + SERVICE_MS;
          setTimeout(
            () =>
              callback(null, {
                value: new Variant({ dataType: DataType.Int32, value: 42 }),
                statusCode: StatusCodes.Good,
                sourceTimestamp: new Date(),
              }),
            busyUntil - Date.now(),
          );
        },
      },
    });
    await server.start();
    mgr = new OpcUaClientManager({
      endpointUrl: ENDPOINT,
      operationTimeout: TIMEOUT_MS,
      maxReconnectAttempts: 0,
    });
    await mgr.connect();
  });

  after(async function () {
    if (mgr) await mgr.disconnect();
    if (server) await server.shutdown(0);
  });

  it("answers what it can in time, fails the rest fast and keeps the connection", async function () {
    let reconnects = 0;
    mgr.on("reconnecting", () => reconnects++);
    const results = [];
    const pending = [];
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const t0 = Date.now();
      pending.push(
        mgr.read("ns=1;s=Slow").then(
          () => results.push({ ok: true, ms: Date.now() - t0 }),
          (e) => results.push({ ok: false, ms: Date.now() - t0, e: e.message }),
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    }
    await Promise.all(pending);

    const ok = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    const slowest = Math.max(...results.map((r) => r.ms));
    expect(results.length).to.be.greaterThan(150);
    // The server handles 5 reads/s: most of those 25 come back.
    expect(ok.length, JSON.stringify(failed.slice(0, 3))).to.be.within(12, 30);
    // Nothing comes back after the operation timeout.
    expect(slowest).to.be.at.most(TIMEOUT_MS + 300);
    // The rest are refused by the client, not lost and not timed out.
    const busy = failed.filter((r) => /^Error reading: Server busy/.test(r.e));
    expect(busy.length).to.be.at.least(failed.length - 5);
    // Refused at once, mostly: the flow learns of the overload right away.
    const fast = busy.filter((r) => r.ms < 100);
    expect(fast.length).to.be.at.least(busy.length / 2);
    expect(mgr.isConnected).to.equal(true);
    expect(reconnects).to.equal(0);
  });

  it("is fast again once the load stops", async function () {
    await new Promise((r) => setTimeout(r, 500));
    const t0 = Date.now();
    const value = await mgr.read("ns=1;s=Slow");
    expect(value.value).to.equal(42);
    expect(Date.now() - t0).to.be.below(SERVICE_MS + 150);
  });
});
