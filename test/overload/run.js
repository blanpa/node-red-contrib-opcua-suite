#!/usr/bin/env node
"use strict";
/* global fetch */

/**
 * Overload test: the OpcPlc simulator is throttled with `docker update
 * --cpus` while three client nodes poll it, faster than it can answer.
 *
 *   node test/overload/run.js [--image <node-red image>] [--json <file>]
 *   npm run test:overload
 *
 * Without --image the Node-RED image is built from this working tree. The
 * plan below first repeats the dashboard comparison of 2026-12-18 (polling
 * every 100 ms on a server limited to 1 % of a CPU, then every 1000 ms, then
 * recovery) and then lets the server's speed change every 20 s while the
 * flow keeps polling every 100 ms.
 *
 * After every window it prints what came back, and at the end it checks:
 *   - Node-RED keeps running and uses one connection;
 *   - every request gets a value or an error: none waits longer than the
 *     operation timeout plus a margin, none is left open at the end;
 *   - no stale answers: nothing comes back later than that either, so no
 *     burst of old answers after the server recovers;
 *   - the throttled server still answers part of the requests in every
 *     window instead of none;
 *   - once the server is back, reads are fast and error free again.
 * Exit code 1 if a check fails.
 */

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildFlow } = require("./flow");

const ROOT = path.resolve(__dirname, "../..");
const PLC_IMAGE =
  process.env.PLC_IMAGE || "mcr.microsoft.com/iotedge/opc-plc:latest";
// As in the dashboard test: the server queues at most 50 requests.
const PLC_ARGS = [
  "--pn=50000",
  "--autoaccept",
  "--unsecuretransport",
  "--sph",
  "--sn=5",
  "--sr=10",
  "--st=uint",
  "--fn=5",
  "--fr=1",
  "--ft=uint",
  "--gn=5",
  "--aa",
  "--msec=10",
  "--mqrc=50",
];
const TIMEOUT_MS = 10000; // operationTimeout of the endpoint in flow.js
const MARGIN_MS = 5000;

// [phase, cpu ("max" or a CPU share; null = unchanged), poll period in ms
// (null = unchanged), seconds to wait before the report]
const PLAN = [
  ["normal", "max", 1000, 25],
  ["throttled, poll 100 ms", 0.01, 100, 30],
  ["throttled, poll 100 ms", null, null, 30],
  ["throttled, poll 1000 ms", null, 1000, 30],
  ["recovered", "max", null, 15],
  ["recovered", null, null, 15],
  ["recovered", null, null, 30],
  ["changing speed, poll 100 ms", 0.05, 100, 20],
  ["changing speed, poll 100 ms", 0.01, null, 20],
  ["changing speed, poll 100 ms", 0.2, null, 20],
  ["changing speed, poll 100 ms", 0.02, null, 20],
  ["recovered", "max", null, 15],
  ["recovered", null, 1000, 30],
];

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const label = opt("--label") || "suite";
const NET = `ovl-${label}`;
const PLC = `ovl-${label}-plc`;
const NR = `ovl-${label}-nr`;

const docker = (...a) =>
  execFileSync("docker", a, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const quiet = (...a) => {
  try {
    return docker(...a);
  } catch (e) {
    return null;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

function cleanup() {
  quiet("rm", "-f", NR, PLC);
  quiet("network", "rm", NET);
}

let base = "";
async function http(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: body
      ? {
          "Content-Type": "application/json",
          "Node-RED-Deployment-Type": "full",
        }
      : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p}: HTTP ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

function connections() {
  // Established TCP connections to port 50000 (0xC350) inside Node-RED.
  const out = quiet(
    "exec",
    NR,
    "node",
    "-e",
    'const l=require("fs").readFileSync("/proc/net/tcp","utf8").split("\\n").slice(1).map(x=>x.trim().split(/\\s+/)).filter(c=>c.length>3&&c[2].endsWith(":C350")&&c[3]==="01");console.log(l.length)',
  );
  return out === null ? null : Number(out);
}

const running = () =>
  quiet("inspect", NR, "--format", "{{.State.Status}}") === "running";

function setCpu(cpu) {
  const value = cpu === "max" ? String(os.cpus().length) : String(cpu);
  docker("update", "--cpus", value, PLC);
}

async function main() {
  let image = opt("--image");
  if (!image) {
    image = "opcua-suite-overload:local";
    console.log(`Building ${image} from ${ROOT} ...`);
    docker("build", "-q", "-t", image, ROOT);
  }
  cleanup();
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });

  docker("network", "create", NET);
  docker(
    "run",
    "-d",
    "--name",
    PLC,
    "--network",
    NET,
    "--network-alias",
    "opcua-server",
    PLC_IMAGE,
    ...PLC_ARGS,
  );
  docker(
    "run",
    "-d",
    "--name",
    NR,
    "--network",
    NET,
    "--tmpfs",
    "/data:uid=1000,gid=1000",
    "-p",
    "127.0.0.1::1880",
    image,
  );
  base = "http://" + docker("port", NR, "1880").split("\n")[0];
  for (let i = 0; ; i++) {
    try {
      await http("GET", "/settings");
      break;
    } catch (e) {
      if (i > 60) throw new Error("Node-RED did not start: " + e.message);
      await sleep(1000);
    }
  }
  await http("POST", "/flows", buildFlow());
  console.log(`Node-RED ${image}, server ${PLC_IMAGE}`);
  await sleep(3000);
  await http("GET", "/overload/stat"); // start the first window

  const rows = [];
  let cpu = "max";
  let rate = 1000;
  const t0 = Date.now();
  console.log(
    `${pad("t", 5)}${pad("phase", 29)}${pad("cpu", 6)}${pad("poll", 7)}` +
      `${lpad("sent", 6)}${lpad("ok", 6)}${lpad("err", 6)}${lpad("ok/s", 7)}` +
      `${lpad("avg ms", 8)}${lpad("oldest answer", 15)}` +
      `${lpad("open", 6)}${lpad("oldest open", 13)}${lpad("conns", 7)}`,
  );
  for (const [phase, nextCpu, nextRate, wait] of PLAN) {
    if (nextCpu !== null) {
      setCpu(nextCpu);
      cpu = nextCpu;
    }
    if (nextRate !== null) {
      await http("GET", `/overload/rate?ms=${nextRate}`);
      rate = nextRate;
    }
    await sleep(wait * 1000);
    const alive = running();
    let s = null;
    try {
      s = alive ? await http("GET", "/overload/stat") : null;
    } catch (e) {
      console.log(`stat failed: ${e.message}`);
    }
    const row = {
      t_s: Math.round((Date.now() - t0) / 1000),
      phase,
      cpu,
      poll_ms: rate,
      seconds: wait,
      alive,
      conns: alive ? connections() : null,
      sent: s ? s.w.sent : null,
      ok: s ? s.w.ok : null,
      err: s ? s.w.err : null,
      avgLatMs: s && s.w.latN ? Math.round(s.w.latSum / s.w.latN) : null,
      maxLatMs: s ? s.w.maxLat : null,
      open: s ? s.backlog : null,
      oldestOpenMs: s ? s.oldestMs : null,
      errs: s ? s.errs : null,
    };
    rows.push(row);
    console.log(
      `${pad(row.t_s, 5)}${pad(phase, 29)}${pad(cpu, 6)}${pad(rate, 7)}` +
        `${lpad(row.sent, 6)}${lpad(row.ok, 6)}${lpad(row.err, 6)}` +
        `${lpad(row.ok === null ? "-" : (row.ok / wait).toFixed(1), 7)}` +
        `${lpad(row.avgLatMs === null ? "-" : row.avgLatMs, 8)}` +
        `${lpad(row.maxLatMs, 15)}${lpad(row.open, 6)}` +
        `${lpad(row.oldestOpenMs, 13)}${lpad(row.conns, 7)}` +
        (alive ? "" : "  NODE-RED EXITED"),
    );
    if (!alive) break;
  }

  // Drain: stop polling and give open requests the timeout to finish.
  let drained = null;
  if (running()) {
    await http("GET", "/overload/rate?ms=3600000");
    await sleep(TIMEOUT_MS + 3000);
    drained = await http("GET", "/overload/stat");
  }

  const last = rows[rows.length - 1] || {};
  const errs = (drained && drained.errs) || last.errs || {};
  console.log("\nErrors reported to the flow:");
  Object.entries(errs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .forEach(([k, v]) => console.log(`  ${lpad(v, 6)}x ${k}`));

  const limit = TIMEOUT_MS + MARGIN_MS;
  const throttled = rows.filter((r) => r.cpu !== "max");
  // The first window after the server is back may still finish old work.
  const settled = rows.filter(
    (r, i) =>
      r.cpu === "max" && i > 0 && rows[i - 1].cpu === "max" && r.t_s > 30,
  );
  const checks = [
    ["Node-RED keeps running", rows.every((r) => r.alive)],
    [
      "one connection to the server at the end",
      last.conns === 1,
      `last: ${last.conns}, most: ${Math.max(...rows.map((r) => r.conns || 0))}`,
    ],
    [
      `no request open longer than ${limit} ms`,
      rows.every((r) => r.oldestOpenMs !== null && r.oldestOpenMs <= limit),
      `longest: ${Math.max(...rows.map((r) => r.oldestOpenMs || 0))} ms`,
    ],
    [
      "every request answered with a value or an error",
      !!drained && drained.backlog === 0,
      drained ? `open after drain: ${drained.backlog}` : "no drain",
    ],
    [
      `no answer older than ${limit} ms (no stale burst)`,
      rows.every((r) => r.maxLatMs !== null && r.maxLatMs <= limit),
      `oldest: ${Math.max(...rows.map((r) => r.maxLatMs || 0))} ms`,
    ],
    [
      "the throttled server answers in every window",
      throttled.every((r) => r.ok > 0),
      `fewest: ${Math.min(...throttled.map((r) => r.ok || 0))} answers`,
    ],
    [
      "fast and error free once the server is back",
      settled.every(
        (r) => r.err === 0 && r.avgLatMs !== null && r.avgLatMs < 200,
      ),
      settled.map((r) => `${r.avgLatMs} ms/${r.err} err`).join(", "),
    ],
  ];
  console.log("\nChecks:");
  for (const [name, ok, detail] of checks) {
    console.log(
      `  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`,
    );
  }

  const json = opt("--json");
  if (json) {
    fs.writeFileSync(
      json,
      JSON.stringify({ image, plc: PLC_IMAGE, rows, drained, checks }, null, 2),
    );
    console.log(`\nwrote ${json}`);
  }
  if (json) {
    fs.writeFileSync(
      json.replace(/\.json$/, "") + ".node-red.log",
      quiet("logs", NR) || "",
    );
  }
  cleanup();
  process.exit(checks.every((c) => c[1]) ? 0 : 1);
}

main().catch((e) => {
  console.error("ERROR: " + e.message);
  cleanup();
  process.exit(2);
});
