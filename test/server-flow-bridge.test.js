"use strict";

const { expect } = require("chai");
const { DataType, StatusCodes, Variant } = require("node-opcua");
const {
  FlowMethodCalls,
  plainValue,
  toStatusCode,
} = require("../lib/server-flow-bridge");

const METHOD = {
  nodeId: "ns=1;i=9",
  methodName: "Check",
  inputArguments: [{ name: "x", dataType: DataType.Int32 }],
  outputArguments: [],
};

describe("server-flow-bridge", function () {
  it("plainValue turns typed arrays into arrays and keeps scalars", function () {
    expect(
      plainValue(
        new Variant({
          dataType: DataType.Double,
          arrayType: 1,
          value: [1.5, 2],
        }),
      ),
    ).to.deep.equal([1.5, 2]);
    expect(
      plainValue(new Variant({ dataType: DataType.String, value: "a" })),
    ).to.equal("a");
    expect(plainValue(undefined)).to.equal(undefined);
  });

  it("toStatusCode takes names, numbers and nothing", function () {
    expect(toStatusCode(undefined)).to.equal(StatusCodes.Good);
    expect(toStatusCode("BadTimeout")).to.equal(StatusCodes.BadTimeout);
    expect(toStatusCode(StatusCodes.BadTimeout.value)).to.equal(
      StatusCodes.BadTimeout,
    );
    expect(() => toStatusCode("BadNonsense")).to.throw(/Unknown status code/);
  });

  it("answers waiting calls with BadShutdown on close", async function () {
    const sent = [];
    const calls = new FlowMethodCalls({
      send: (m) => sent.push(m),
      timeoutMs: 60000,
    });
    const handler = calls.handler(METHOD, true, null);
    const pending = handler(
      [new Variant({ dataType: DataType.Int32, value: 4 })],
      null,
    );
    expect(sent).to.have.length(1);
    expect(sent[0]).to.include({ topic: "call", command: "methodResult" });
    expect(sent[0].payload).to.deep.equal([4]);
    calls.close();
    expect((await pending).statusCode).to.equal(StatusCodes.BadShutdown);
    expect(calls.pending.size).to.equal(0);
  });

  it("ignores msg.payload for a method without output arguments", async function () {
    const sent = [];
    const calls = new FlowMethodCalls({ send: (m) => sent.push(m) });
    const pending = calls.handler(METHOD, true, null)([], null);
    // The call message sent back unchanged still carries the inputs.
    expect(calls.answer({ ...sent[0] })).to.deep.equal({ statusCode: "Good" });
    const result = await pending;
    expect(result.statusCode).to.equal(StatusCodes.Good);
    expect(result.outputArguments).to.deep.equal([]);
  });

  it("answers BadInternalError when the flow's output cannot be sent", async function () {
    const warnings = [];
    const calls = new FlowMethodCalls({
      send: () => {
        throw new Error("no output");
      },
      warn: (w) => warnings.push(w),
    });
    const result = await calls.handler(METHOD, true, null)([], null);
    expect(result.statusCode).to.equal(StatusCodes.BadInternalError);
    expect(warnings[0]).to.match(/no output/);
    expect(calls.pending.size).to.equal(0);
  });
});
