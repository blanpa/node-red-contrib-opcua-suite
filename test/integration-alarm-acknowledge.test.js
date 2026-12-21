"use strict";

/**
 * Integration test: alarms through the real opcua-event node against a
 * node-opcua server with an AlarmConditionType instance.
 *
 * - an alarm event carries conditionId, acked and active;
 * - msg.action = "acknowledge" with that event acknowledges the alarm on the
 *   server (its AckedState becomes true);
 * - acknowledging it again is refused by the server and reported as an error;
 * - msg.action = "refresh" delivers the alarm again (ConditionRefresh), so a
 *   flow started after the alarm came up still learns about it.
 */

const { testPort } = require("./helpers/test-port");
const { expect } = require("chai");
const { OPCUAServer, DataType } = require("node-opcua");
const {
  createRED,
  loadNode,
  makeNode,
  closeNode,
  input,
  waitFor,
} = require("./helpers/live-node-harness");

const PORT = testPort("integration-alarm-acknowledge");
const ENDPOINT = `opc.tcp://localhost:${PORT}/UA/AlarmTest`;

describe("Integration: acknowledging alarms with opcua-event", function () {
  this.timeout(60000);

  let server;
  let alarm;
  let limitAlarm;
  let nodes;

  before(async function () {
    server = new OPCUAServer({
      port: PORT,
      resourcePath: "/UA/AlarmTest",
      allowAnonymous: true,
    });
    await server.initialize();
    const addressSpace = server.engine.addressSpace;
    addressSpace.installAlarmsAndConditionsService();
    const ns = addressSpace.getOwnNamespace();
    const tank = ns.addObject({
      browseName: "Tank",
      nodeId: "s=Tank",
      organizedBy: addressSpace.rootFolder.objects,
      eventSourceOf: addressSpace.rootFolder.objects.server,
      eventNotifier: 1,
    });
    const level = ns.addVariable({
      browseName: "Level",
      componentOf: tank,
      dataType: DataType.Double,
      value: { dataType: DataType.Double, value: 0 },
    });
    alarm = ns.instantiateAlarmCondition(
      "AlarmConditionType",
      {
        browseName: "LevelAlarm",
        nodeId: "s=Tank.LevelAlarm",
        componentOf: tank,
        conditionSource: tank,
        inputNode: level,
        optionals: ["ShelvingState", "MaxTimeShelved"],
      },
      { maxTimeShelved: { dataType: DataType.Double, value: 3600000 } },
    );
    alarm.setEnabledState(true);
    // node-opcua leaves the shelving state machine without a state.
    alarm.shelvingState.setState("Unshelved");
    // A plain AlarmConditionType answers Enable with BadInternalError in
    // node-opcua (it cannot evaluate itself); a limit alarm can.
    limitAlarm = ns.instantiateExclusiveLimitAlarm("ExclusiveLimitAlarmType", {
      browseName: "LimitAlarm",
      nodeId: "s=Tank.LimitAlarm",
      componentOf: tank,
      conditionSource: tank,
      inputNode: level,
      highLimit: 10,
      lowLimit: -10,
    });
    limitAlarm.setEnabledState(true);
    await server.start();

    const RED = createRED();
    loadNode(RED, "opcua-endpoint.js");
    loadNode(RED, "opcua-event.js");
    const endpoint = makeNode(RED, "opcua-endpoint", {
      id: "ep",
      endpointUrl: ENDPOINT,
    });
    const event = makeNode(RED, "opcua-event", {
      id: "ev",
      endpoint: "ep",
      sourceNodeId: "i=2253",
      eventType: "AlarmConditionType",
    });
    nodes = { endpoint, event };
  });

  after(async function () {
    if (nodes) {
      await closeNode(nodes.event);
      await closeNode(nodes.endpoint);
    }
    if (server) await server.shutdown(0);
  });

  const alarmEvents = () =>
    nodes.event.sent.filter(
      (m) => m.operation === "event" && m.payload.conditionId,
    );

  it("delivers an alarm with conditionId, acked and active", async function () {
    await input(nodes.event, { action: "subscribe" });
    alarm.activateAlarm();
    alarm.raiseNewCondition({
      message: "level high",
      severity: 700,
      retain: true,
    });
    expect(await waitFor(() => alarmEvents().length > 0, 10000)).to.equal(true);
    const p = alarmEvents().at(-1).payload;
    expect(p.conditionId).to.equal("ns=1;s=Tank.LevelAlarm");
    expect(p.acked).to.equal(false);
    expect(p.active).to.equal(true);
    expect(Buffer.isBuffer(p.eventId)).to.equal(true);
  });

  it("acknowledges the alarm with the event as msg.payload", async function () {
    const p = alarmEvents().at(-1).payload;
    const reply = { sent: [] };
    await new Promise((resolve) =>
      nodes.event._events.input[0](
        { action: "acknowledge", payload: p, comment: "seen" },
        (m) => reply.sent.push(m),
        (err) => {
          reply.err = err;
          resolve();
        },
      ),
    );
    expect(reply.err, reply.err && reply.err.message).to.equal(undefined);
    expect(reply.sent[0].statusCode).to.match(/^Good/);
    expect(alarm.ackedState.getValue()).to.equal(true);
  });

  it("reports a refused acknowledge as an error", async function () {
    const p = alarmEvents().at(-1).payload;
    let err;
    const sent = [];
    await new Promise((resolve) =>
      nodes.event._events.input[0](
        // The EventId of an event the server does not know.
        {
          action: "acknowledge",
          conditionId: p.conditionId,
          eventId: Buffer.alloc(16),
        },
        (m) => sent.push(m),
        (e) => {
          err = e;
          resolve();
        },
      ),
    );
    expect(err && err.message).to.match(
      /acknowledge of ns=1;s=Tank.LevelAlarm rejected: Bad/,
    );
    expect(sent[0].error).to.be.an("error");
  });

  it("refresh sends the state of the alarm again", async function () {
    const before = alarmEvents().length;
    await input(nodes.event, { action: "refresh" });
    expect(await waitFor(() => alarmEvents().length > before, 10000)).to.equal(
      true,
    );
    expect(alarmEvents().at(-1).payload.acked).to.equal(true);
  });

  async function act(msg) {
    let err;
    const sent = [];
    await new Promise((resolve) =>
      nodes.event._events.input[0](
        msg,
        (m) => sent.push(m),
        (e) => {
          err = e;
          resolve();
        },
      ),
    );
    if (err) throw err;
    return sent[0];
  }

  it("adds a comment to the alarm", async function () {
    const p = alarmEvents().at(-1).payload;
    const before = alarmEvents().length;
    const out = await act({
      action: "addcomment",
      payload: p,
      comment: "checked the tank",
    });
    expect(out.statusCode).to.match(/^Good/);
    expect(await waitFor(() => alarmEvents().length > before, 10000)).to.equal(
      true,
    );
    expect(alarmEvents().at(-1).payload.comment).to.equal("checked the tank");
  });

  it("shelves the alarm for a time and unshelves it", async function () {
    const p = alarmEvents().at(-1).payload;
    // node-opcua's alarm snapshot leaves ShelvingState.CurrentState empty in
    // the event; the state is checked on the alarm itself.
    expect(alarm.shelvingState.getCurrentState()).to.equal("Unshelved");
    let out = await act({
      action: "timedshelve",
      conditionId: p.conditionId,
      shelvingTime: 60000,
    });
    expect(out.statusCode).to.match(/^Good/);
    expect(alarm.shelvingState.getCurrentState()).to.equal("TimedShelved");
    out = await act({ action: "unshelve", conditionId: p.conditionId });
    expect(out.statusCode).to.match(/^Good/);
    expect(alarm.shelvingState.getCurrentState()).to.equal("Unshelved");
    const error = await act({
      action: "timedshelve",
      conditionId: p.conditionId,
    }).catch((e) => e);
    expect(error.message).to.match(/needs msg.shelvingTime/);
  });

  it("disables and enables an alarm", async function () {
    expect(alarmEvents().at(-1).payload.enabled).to.equal(true);
    const conditionId = "ns=1;s=Tank.LimitAlarm";
    await act({ action: "disable", conditionId });
    expect(limitAlarm.getEnabledState()).to.equal(false);
    await act({ action: "enable", conditionId });
    expect(limitAlarm.getEnabledState()).to.equal(true);
  });

  it("rejects an unknown action", async function () {
    let err;
    await new Promise((resolve) =>
      nodes.event._events.input[0](
        { action: "acknowlege" },
        () => {},
        (e) => {
          err = e;
          resolve();
        },
      ),
    );
    expect(err && err.message).to.match(/Unknown action "acknowlege"/);
  });
});
