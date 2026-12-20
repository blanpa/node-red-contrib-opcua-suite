"use strict";

/**
 * Flow for the overload test (test/overload/run.js).
 *
 * Three opcua-client nodes share one endpoint and read a value of the OpcPlc
 * simulator on every tick of a timer. The timer's period is set over HTTP
 * (GET /overload/rate?ms=100), so the runner can poll faster than the
 * throttled server can answer.
 *
 * Every request is tracked by id from the moment it is sent until it comes
 * back, as a value or as an error (output or catch node, whichever is first).
 * GET /overload/stat returns the totals, the requests still open and the
 * figures of the window since the previous call:
 *
 *   sent, ok, err          totals
 *   backlog, oldestMs      requests without answer or error, and the age of
 *                          the oldest of them
 *   w.ok, w.err, w.latSum, w.latN, w.maxLat
 *                          answers in the window; maxLat is the age of the
 *                          oldest request answered (value or error)
 *   errs                   error messages (digits replaced by N) and counts
 */

const ENDPOINT =
  process.env.OVERLOAD_ENDPOINT || "opc.tcp://opcua-server:50000";
const NODES = ["ns=3;s=StepUp", "ns=3;s=FastUInt1", "ns=3;s=SlowUInt1"];
const TAB = "ovl-tab";

const INIT = `
global.set("ovl", {
  seq: 0, sent: 0, ok: 0, err: 0, rate: 0,
  pending: new Map(), errs: {},
  w: { sent: 0, ok: 0, err: 0, latSum: 0, latN: 0, maxLat: 0 },
});`;

const TICKER = `
const st = global.get("ovl");
const prev = context.get("timer");
if (prev) clearInterval(prev);
const ms = Math.max(10, Number(msg.rate) || 1000);
st.rate = ms;
const NODES = ${JSON.stringify(NODES)};
context.set("timer", setInterval(() => {
  NODES.forEach((topic, i) => {
    const id = ++st.seq;
    st.pending.set(id, Date.now());
    st.sent++; st.w.sent++;
    const out = [null, null, null];
    out[i] = { _req: id, topic };
    node.send(out);
  });
}, ms));
return null;`;

const DONE = `
const st = global.get("ovl");
const t0 = st.pending.get(msg._req);
if (t0 === undefined) return null; // already counted (output and catch)
st.pending.delete(msg._req);
const lat = Date.now() - t0;
if (lat > st.w.maxLat) st.w.maxLat = lat;
if (msg.error) {
  st.err++; st.w.err++;
  const e = msg.error;
  const text = typeof e === "string" ? e : String(e.message || JSON.stringify(e));
  const key = text.replace(/[0-9]+/g, "N").slice(0, 140);
  st.errs[key] = (st.errs[key] || 0) + 1;
} else {
  st.ok++; st.w.ok++; st.w.latSum += lat; st.w.latN++;
}
return null;`;

const STAT = `
const st = global.get("ovl");
const first = st.pending.values().next();
msg.payload = {
  sent: st.sent, ok: st.ok, err: st.err, rate: st.rate,
  backlog: st.pending.size,
  oldestMs: first.done ? 0 : Date.now() - first.value,
  w: st.w, errs: st.errs,
};
st.w = { sent: 0, ok: 0, err: 0, latSum: 0, latN: 0, maxLat: 0 };
return msg;`;

const RATE = `
const ms = Number(msg.req.query.ms);
msg.payload = { rate: ms };
return [{ rate: ms }, msg];`;

function buildFlow() {
  const n = (o) => Object.assign({ z: TAB, x: 0, y: 0, wires: [] }, o);
  const clients = ["c1", "c2", "c3"].map((id, i) =>
    n({
      id: `ovl-${id}`,
      type: "opcua-client",
      name: id,
      endpoint: "ovl-ep",
      defaultOperation: "read",
      x: 500,
      y: 80 + i * 60,
      wires: [["ovl-done"]],
    }),
  );
  return [
    { id: TAB, type: "tab", label: "Overload test" },
    {
      id: "ovl-ep",
      type: "opcua-endpoint",
      name: "OpcPlc",
      endpointUrl: ENDPOINT,
      securityMode: "None",
      securityPolicy: "None",
      poolSize: 1,
      operationTimeout: 10000,
    },
    n({
      id: "ovl-start",
      type: "inject",
      once: true,
      onceDelay: 1,
      props: [{ p: "rate", v: "1000", vt: "num" }],
      repeat: "",
      x: 120,
      y: 80,
      wires: [["ovl-ticker"]],
    }),
    n({
      id: "ovl-ticker",
      type: "function",
      name: "ticker",
      func: TICKER,
      initialize: INIT,
      finalize: 'clearInterval(context.get("timer"));',
      outputs: 3,
      x: 300,
      y: 140,
      wires: clients.map((c) => [c.id]),
    }),
    ...clients,
    n({
      id: "ovl-catch",
      type: "catch",
      scope: clients.map((c) => c.id),
      uncaught: false,
      x: 500,
      y: 300,
      wires: [["ovl-done"]],
    }),
    n({
      id: "ovl-done",
      type: "function",
      name: "count",
      func: DONE,
      outputs: 1,
      x: 700,
      y: 140,
    }),
    n({
      id: "ovl-http-stat",
      type: "http in",
      url: "/overload/stat",
      method: "get",
      x: 120,
      y: 400,
      wires: [["ovl-stat"]],
    }),
    n({
      id: "ovl-stat",
      type: "function",
      name: "stat",
      func: STAT,
      outputs: 1,
      x: 300,
      y: 400,
      wires: [["ovl-res"]],
    }),
    n({
      id: "ovl-http-rate",
      type: "http in",
      url: "/overload/rate",
      method: "get",
      x: 120,
      y: 460,
      wires: [["ovl-rate"]],
    }),
    n({
      id: "ovl-rate",
      type: "function",
      name: "rate",
      func: RATE,
      outputs: 2,
      x: 300,
      y: 460,
      wires: [["ovl-ticker"], ["ovl-res"]],
    }),
    n({ id: "ovl-res", type: "http response", x: 500, y: 430 }),
  ];
}

module.exports = { buildFlow, NODES };
