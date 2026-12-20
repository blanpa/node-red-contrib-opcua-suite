"use strict";

const { expect } = require("chai");
const { RequestGate } = require("../lib/request-gate");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("RequestGate", function () {
  it("lets requests through up to the limit and queues the rest in order", async function () {
    const gate = new RequestGate({ timeoutMs: 1000, initial: 2 });
    const order = [];
    await gate.enter("a");
    await gate.enter("b");
    const c = gate.enter("c").then(() => order.push("c"));
    const d = gate.enter("d").then(() => order.push("d"));
    expect(gate.inFlight).to.equal(2);
    expect(gate.queue).to.have.length(2);
    gate.leave(5, false);
    gate.leave(5, false);
    await Promise.all([c, d]);
    expect(order).to.deep.equal(["c", "d"]);
    expect(gate.inFlight).to.equal(2);
  });

  it("halves the limit on slow answers, at most once per answer time", function () {
    const gate = new RequestGate({ timeoutMs: 1000, initial: 16 });
    gate.inFlight = 3;
    gate.leave(400, false); // slower than a quarter of the timeout
    expect(gate.limit).to.equal(8);
    gate.leave(400, false); // same round trip: no second cut
    gate.leave(10, true); // timeout, same round trip
    expect(gate.limit).to.equal(8);
  });

  it("raises the limit again on fast answers, up to max", function () {
    const gate = new RequestGate({ timeoutMs: 1000, initial: 1, max: 4 });
    for (let i = 0; i < 100; i++) {
      gate.inFlight = 1;
      gate.leave(2, false);
    }
    expect(gate.limit).to.equal(4);
  });

  it("fails a request at once when its wait would exceed half the timeout", async function () {
    const gate = new RequestGate({ timeoutMs: 1000, initial: 1 });
    await gate.enter("first");
    gate.latency = 400; // answers take 400 ms: two queued = 800 ms > 500 ms
    const queued = gate.enter("second");
    const error = await gate.enter("third").catch((e) => e);
    expect(error).to.be.an("error");
    expect(error.code).to.equal("SERVER_BUSY");
    expect(error.message).to.match(/^Server busy: third not sent/);
    gate.leave(400, false);
    await queued;
  });

  it("fails a queued request that gets no turn within half the timeout", async function () {
    const gate = new RequestGate({ timeoutMs: 100, initial: 1 });
    await gate.enter("first");
    const t0 = Date.now();
    const error = await gate.enter("second").catch((e) => e);
    expect(error.code).to.equal("SERVER_BUSY");
    expect(Date.now() - t0).to.be.within(40, 150);
    expect(gate.queue).to.have.length(0);
    // A late leave() of the first request does not hand its slot to the
    // request that already failed.
    gate.leave(5, false);
    expect(gate.inFlight).to.equal(0);
    await sleep(0);
  });
});
