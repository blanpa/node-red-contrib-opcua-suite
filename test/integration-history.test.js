"use strict";

/**
 * Integration test: historical access (OPC 10000-11) against a real server.
 *
 * Raw values and aggregates (ReadProcessed) come from node-opcua's own
 * historian. node-opcua's server answers ReadAtTime, ReadEvents and the
 * HistoryUpdate service with "unsupported", so the test server implements
 * them here: that checks that the server decodes what the client sends and
 * that the client reads the answer, as a historian on a PLC would.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const {
  OPCUAServer,
  DataType,
  DataValue,
  Variant,
  StatusCodes,
  MessageSecurityMode,
  SecurityPolicy,
  ReadAtTimeDetails,
  HistoryReadResult,
  HistoryData,
} = require("node-opcua");
const types = require("node-opcua-types");
const { addAggregateSupport } = require("node-opcua-aggregates");

const OpcUaClientManager = require("../lib/opcua-client-manager");

const PORT = testPort("integration-history");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/HistoryTest`;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const at = (s) => new Date(T0 + s * 1000);

describe("Integration: historical access", function () {
  this.timeout(60000);

  let server;
  let mgr;
  const updates = [];
  const events = [
    { time: at(5), message: "Tank high", severity: 700 },
    { time: at(15), message: "Tank low", severity: 300 },
  ];

  before(async function () {
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/HistoryTest",
      securityModes: [MessageSecurityMode.None],
      securityPolicies: [SecurityPolicy.None],
      allowAnonymous: true,
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    const ns = addressSpace.getOwnNamespace();
    const temp = ns.addVariable({
      organizedBy: addressSpace.rootFolder.objects,
      browseName: "Temp",
      nodeId: "s=Temp",
      dataType: "Double",
      accessLevel: "CurrentRead | HistoryRead | HistoryWrite",
      userAccessLevel: "CurrentRead | HistoryRead | HistoryWrite",
      value: { dataType: DataType.Double, value: 0 },
    });
    addressSpace.installHistoricalDataNode(temp, { maxOnlineValues: 1000 });
    addAggregateSupport(addressSpace);
    // 20 values, one a second, value = second.
    for (let s = 0; s < 20; s++) {
      await temp.varHistorian.push(
        new DataValue({
          value: { dataType: DataType.Double, value: s },
          sourceTimestamp: at(s),
          serverTimestamp: at(s),
        }),
      );
    }

    // ReadAtTime: the stored value at each time, or the one before it.
    const historyRead = temp.historyRead.bind(temp);
    temp.historyRead = async (context, details, ...rest) => {
      if (!(details instanceof ReadAtTimeDetails)) {
        return historyRead(context, details, ...rest);
      }
      const dataValues = details.reqTimes.map((t) => {
        const s = Math.floor((t.getTime() - T0) / 1000);
        return new DataValue({
          value: { dataType: DataType.Double, value: s },
          sourceTimestamp: at(s),
          statusCode: StatusCodes.Good,
        });
      });
      return new HistoryReadResult({
        statusCode: StatusCodes.Good,
        historyData: new HistoryData({ dataValues }),
      });
    };

    // Event history of the Server object, fields chosen by the filter.
    const serverObject = addressSpace.rootFolder.objects.server;
    serverObject.historyRead = async (context, details) => {
      const names = details.filter.selectClauses.map((c) =>
        c.browsePath.map((q) => q.name).join("/"),
      );
      const from = details.startTime.getTime();
      const to = details.endTime.getTime();
      const field = (e, name) =>
        ({
          Time: new Variant({ dataType: DataType.DateTime, value: e.time }),
          Message: new Variant({
            dataType: DataType.LocalizedText,
            value: { text: e.message },
          }),
          Severity: new Variant({
            dataType: DataType.UInt16,
            value: e.severity,
          }),
        })[name] || new Variant({ dataType: DataType.Null });
      return new HistoryReadResult({
        statusCode: StatusCodes.Good,
        historyData: new types.HistoryEvent({
          events: events
            .filter((e) => e.time >= from && e.time <= to)
            .map(
              (e) =>
                new types.HistoryEventFieldList({
                  eventFields: names.map((n) => field(e, n)),
                }),
            ),
        }),
      });
    };

    // HistoryUpdate: node-opcua answers BadServiceUnsupported. This one
    // keeps what it got and refuses inserts at an existing time.
    server._on_HistoryUpdateRequest = function (message, channel) {
      this._apply_on_SessionObject(
        types.HistoryUpdateResponse,
        message,
        channel,
        (_session, sendResponse) => {
          const results = message.request.historyUpdateDetails.map((d) => {
            updates.push(d);
            if (d instanceof types.UpdateDataDetails) {
              return new types.HistoryUpdateResult({
                statusCode: StatusCodes.Good,
                operationResults: d.updateValues.map((dv) =>
                  d.performInsertReplace === types.PerformUpdateType.Insert &&
                  dv.sourceTimestamp.getTime() < T0 + 20000
                    ? StatusCodes.BadEntryExists
                    : StatusCodes.GoodEntryInserted,
                ),
              });
            }
            return new types.HistoryUpdateResult({
              statusCode: StatusCodes.Good,
              operationResults: [],
            });
          });
          sendResponse(new types.HistoryUpdateResponse({ results }));
        },
      );
    };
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

  it("reads raw values in a time range", async function () {
    const r = await mgr.historyRead("ns=1;s=Temp", at(2), at(6));
    expect(r.values.map((v) => v.value)).to.deep.equal([2, 3, 4, 5, 6]);
    expect(r.statusCode).to.match(/^Good/);
  });

  it("stops at maxValues and releases the continuation point", async function () {
    const r = await mgr.historyRead("ns=1;s=Temp", at(0), at(19), {
      maxValues: 5,
    });
    expect(r.values.map((v) => v.value)).to.deep.equal([0, 1, 2, 3, 4]);
    // A released continuation point does not block the next read.
    const again = await mgr.historyRead("ns=1;s=Temp", at(10), at(11));
    expect(again.values.map((v) => v.value)).to.deep.equal([10, 11]);
  });

  it("reads an aggregate per interval (ReadProcessed)", async function () {
    const r = await mgr.historyReadProcessed(
      "ns=1;s=Temp",
      at(0),
      at(10),
      "Average",
      5000,
    );
    expect(r.values).to.have.length(2);
    // Average of 0..4 and of 5..9.
    expect(r.values[0].value).to.be.closeTo(2, 0.5);
    expect(r.values[1].value).to.be.closeTo(7, 0.5);
    expect(r.values[0].sourceTimestamp.getTime()).to.equal(at(0).getTime());
  });

  it("takes the aggregate name in any case", async function () {
    const r = await mgr.historyReadProcessed(
      "ns=1;s=Temp",
      at(0),
      at(10),
      "maximum",
      10000,
    );
    expect(r.values[0].value).to.equal(9);
  });

  it("names the aggregates when one is unknown", async function () {
    const error = await mgr
      .historyReadProcessed("ns=1;s=Temp", at(0), at(10), "Mean", 5000)
      .catch((e) => e);
    expect(error.message).to.match(/Unknown aggregate "Mean".*Average/);
  });

  it("reports an aggregate the server does not offer", async function () {
    // node-opcua's server offers Interpolative, Minimum, Maximum, Average.
    const error = await mgr
      .historyReadProcessed("ns=1;s=Temp", at(0), at(10), "Total", 5000)
      .catch((e) => e);
    expect(error.message).to.match(/History read of ns=1;s=Temp refused: Bad/);
    expect(error.result.statusCode).to.match(/^Bad/);
  });

  it("reads values at given times (ReadAtTime)", async function () {
    const r = await mgr.historyReadAtTime("ns=1;s=Temp", [
      at(3.5),
      at(12),
      at(7),
    ]);
    expect(r.values.map((v) => v.value)).to.deep.equal([3, 12, 7]);
  });

  it("reads stored events of the Server object (ReadEvents)", async function () {
    const r = await mgr.historyReadEvents("i=2253", at(0), at(10), {
      fields: ["Time", "Message", "Severity"],
    });
    expect(r.events).to.have.length(1);
    expect(r.events[0].message).to.equal("Tank high");
    expect(r.events[0].severity).to.equal(700);
    expect(new Date(r.events[0].time).getTime()).to.equal(at(5).getTime());
  });

  it("writes values into the history (HistoryUpdate)", async function () {
    const r = await mgr.historyUpdateData(
      "ns=1;s=Temp",
      [
        { value: 42.5, sourceTimestamp: at(30) },
        { value: 43, sourceTimestamp: at(31).toISOString() },
      ],
      "insert",
    );
    expect(r.operationResults).to.have.length(2);
    expect(r.operationResults[0]).to.match(/^GoodEntryInserted/);
    const d = updates.at(-1);
    expect(d).to.be.instanceOf(types.UpdateDataDetails);
    expect(d.nodeId.toString()).to.equal("ns=1;s=Temp");
    expect(d.performInsertReplace).to.equal(types.PerformUpdateType.Insert);
    expect(d.updateValues.map((v) => v.value.value)).to.deep.equal([42.5, 43]);
    expect(d.updateValues[0].value.dataType).to.equal(DataType.Double);
    expect(d.updateValues[1].sourceTimestamp.getTime()).to.equal(
      at(31).getTime(),
    );
  });

  it("reports a refused value of a history update as an error", async function () {
    const error = await mgr
      .historyUpdateData(
        "ns=1;s=Temp",
        [
          { value: 1, sourceTimestamp: at(40) },
          { value: 2, sourceTimestamp: at(3) },
        ],
        "insert",
      )
      .catch((e) => e);
    expect(error.message).to.match(/refused: BadEntryExists/);
    expect(error.result.operationResults[0]).to.match(/^Good/);
    expect(error.result.operationResults[1]).to.match(/^BadEntryExists/);
  });

  it("checks the history update arguments", async function () {
    const noTime = await mgr
      .historyUpdateData("ns=1;s=Temp", [{ value: 1 }])
      .catch((e) => e);
    expect(noTime.message).to.match(/sourceTimestamp/);
    const badMode = await mgr
      .historyUpdateData("ns=1;s=Temp", [{ value: 1, sourceTimestamp: 0 }], "x")
      .catch((e) => e);
    expect(badMode.message).to.match(/Unknown updateType/);
  });

  it("deletes a time range or single times", async function () {
    await mgr.historyDelete("ns=1;s=Temp", {
      startTime: at(1),
      endTime: at(2),
    });
    let d = updates.at(-1);
    expect(d).to.be.instanceOf(types.DeleteRawModifiedDetails);
    expect(d.startTime.getTime()).to.equal(at(1).getTime());
    expect(d.endTime.getTime()).to.equal(at(2).getTime());
    await mgr.historyDelete("ns=1;s=Temp", { times: [at(4), at(5)] });
    d = updates.at(-1);
    expect(d).to.be.instanceOf(types.DeleteAtTimeDetails);
    expect(d.reqTimes.map((t) => t.getTime())).to.deep.equal([
      at(4).getTime(),
      at(5).getTime(),
    ]);
  });
});
