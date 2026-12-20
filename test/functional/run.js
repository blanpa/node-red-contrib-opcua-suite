#!/usr/bin/env node
"use strict";

/**
 * Runs the function test suite (examples/15 - Function Test Suite.json)
 * against a Node-RED instance and exits non-zero if any test fails.
 *
 *   1. waits until Node-RED answers on its admin API
 *   2. deploys the suite (full deploy, credentials included)
 *   3. trusts the test server's certificate the way a user does with
 *      Trust in the endpoint dialog: the secured endpoints' first connect
 *      is rejected, the certificate shows up as rejected, and the runner
 *      trusts it (a server certificate that is not rejected on a fresh
 *      user directory fails the run)
 *   4. waits for the run the deploy starts and polls
 *      GET /opcua-functest/results until it has finished
 *   5. prints one line per test and a summary
 *
 * Environment:
 *   NODE_RED_URL   default http://localhost:1880
 *   FLOW_FILE      default examples/15 - Function Test Suite.json
 *   NO_DEPLOY=1    use the deployed flow and only start a new run
 *   RUN_TIMEOUT_S  default 900
 */

const fs = require("fs");
const path = require("path");
const http = require("http");

const NODE_RED_URL = process.env.NODE_RED_URL || "http://localhost:1880";
const FLOW_FILE =
  process.env.FLOW_FILE ||
  path.join(__dirname, "..", "..", "examples", "15 - Function Test Suite.json");
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_S || 900) * 1000;

function request(method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, NODE_RED_URL);
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: Object.assign(
          { "Content-Type": "application/json" },
          data ? { "Content-Length": Buffer.byteLength(data) } : {},
          headers,
        ),
        timeout: 10000,
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (e) {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForNodeRed() {
  const deadline = Date.now() + 120000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await request("GET", "/settings");
      if (res.status === 200) return res.json;
      last = "HTTP " + res.status;
    } catch (e) {
      last = e.message;
    }
    await sleep(1000);
  }
  throw new Error(`Node-RED not reachable at ${NODE_RED_URL} (${last})`);
}

async function results() {
  const res = await request("GET", "/opcua-functest/results");
  if (res.status !== 200 || !res.json) return null;
  return res.json;
}

function pad(s, n) {
  s = String(s);
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

/**
 * Compares the node types this package registered in Node-RED with the
 * types used in the deployed flow. Every installed type must be used.
 */
async function checkCoverage() {
  const nodes = await request("GET", "/nodes", undefined, {
    Accept: "application/json",
  });
  const flows = await request("GET", "/flows");
  if (nodes.status !== 200 || flows.status !== 200) {
    console.log("Node type coverage: could not read /nodes or /flows");
    return false;
  }
  const installed = nodes.json
    .filter((set) => set.module === "node-red-contrib-opcua-suite")
    .flatMap((set) => set.types);
  const list = Array.isArray(flows.json) ? flows.json : flows.json.flows;
  console.log("");
  console.log(
    `Node types of node-red-contrib-opcua-suite (${installed.length} installed):`,
  );
  let ok = installed.length > 0;
  for (const type of installed) {
    const count = list.filter((n) => n.type === type).length;
    if (!count) ok = false;
    console.log(
      `  ${count ? "USED   " : "MISSING"} ${pad(type, 26)} ${count} in the flow`,
    );
  }
  console.log("");
  return ok;
}

/**
 * Trusts the server certificates the secured endpoints were refused with.
 * Returns false when none shows up as rejected: on a fresh PKI the test
 * server's certificate must be rejected, not accepted on its own.
 */
async function trustServerCertificates(flow) {
  // The suite's client nodes connect only when their test runs, so open each
  // secured endpoint once, as the editor's Browse button does. On a fresh
  // PKI this attempt is refused and leaves the server certificate rejected.
  const secured = flow.filter(
    (n) => n.type === "opcua-endpoint" && n.securityMode !== "None",
  );
  for (const ep of secured) {
    await request("POST", "/opcua-browse-client/browse", {
      endpointId: ep.id,
    }).catch(() => null);
  }
  const deadline = Date.now() + 60000;
  let list = null;
  while (Date.now() < deadline) {
    const res = await request("GET", "/opcua-endpoint/server-certs");
    list = res.status === 200 ? res.json : null;
    if (list && (list.rejected.length || list.trusted.length)) break;
    await sleep(1000);
  }
  if (list && !list.rejected.length && list.trusted.length) {
    // A rerun of a deployed suite: trusted by the run before.
    if (process.env.NO_DEPLOY === "1") return true;
    console.log("  FAILED  server certificate trusted without being asked");
    return false;
  }
  if (!list || !list.rejected.length) {
    console.log(
      "  FAILED  " +
        (list
          ? "no secured endpoint reached the server"
          : "the server certificate list could not be read"),
    );
    return false;
  }
  for (const cert of list.rejected) {
    const res = await request("POST", "/opcua-endpoint/server-certs/trust", {
      thumbprint: cert.thumbprint,
    });
    const ok = res.status === 200;
    console.log(
      `  ${ok ? "TRUSTED" : "FAILED "} server certificate ${cert.applicationUri} (${cert.thumbprint})`,
    );
    if (!ok) return false;
  }
  return true;
}

/** The shared editor files every dialog loads must be served. */
async function checkEditorResources() {
  let ok = true;
  for (const file of ["opcua-editor.css", "opcua-editor.js"]) {
    const res = await request(
      "GET",
      `/resources/node-red-contrib-opcua-suite/${file}`,
    );
    const served = res.status === 200 && res.text.length > 0;
    if (!served) ok = false;
    console.log(`  ${served ? "SERVED " : "MISSING"} editor resource ${file}`);
  }
  return ok;
}

async function main() {
  console.log(`Node-RED: ${NODE_RED_URL}`);
  const settings = await waitForNodeRed();
  console.log(`Node-RED ${settings && settings.version} is up`);

  const flow = JSON.parse(fs.readFileSync(FLOW_FILE, "utf8"));
  const before = await results().catch(() => null);
  const previousRun = before && before.state ? before.state.runId : null;

  if (process.env.NO_DEPLOY === "1") {
    const res = await request("POST", "/inject/ft-start");
    if (res.status !== 200) throw new Error(`start failed: HTTP ${res.status}`);
    console.log("Started a new run of the deployed suite");
  } else {
    const res = await request("POST", "/flows", flow, {
      "Node-RED-Deployment-Type": "full",
    });
    if (res.status !== 200 && res.status !== 204) {
      throw new Error(`deploy failed: HTTP ${res.status} ${res.text}`);
    }
    console.log(`Deployed ${path.basename(FLOW_FILE)} (${flow.length} nodes)`);
  }

  const coverageOk = (await checkCoverage()) && (await checkEditorResources());
  console.log("Server certificates:");
  const trustOk = await trustServerCertificates(flow);

  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let lastReported = 0;
  let data = null;
  for (;;) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the run");
    await sleep(1000);
    data = await results().catch(() => null);
    const st = data && data.state;
    if (!st || st.runId === previousRun) continue;
    const list = data.results || [];
    for (; lastReported < list.length; lastReported++) {
      const r = list[lastReported];
      const line = `${r.ok ? "PASS" : "FAIL"}  ${pad(r.id, 6)} ${pad(r.name, 62)} ${pad(r.durationMs + " ms", 9)}`;
      console.log(r.ok ? line : `${line}\n      ${r.detail}`);
    }
    if (!st.running && st.finishedAt) break;
  }

  const st = data.state;
  const failed = data.results.filter((r) => !r.ok);
  console.log("");
  console.log(`${st.passed} passed, ${st.failed} failed, ${st.total} total`);
  if (failed.length) {
    console.log("Failed tests:");
    for (const r of failed) console.log(`  ${r.id} ${r.name}: ${r.detail}`);
  }
  if (!coverageOk) {
    console.log(
      "Node type coverage or editor resources incomplete (see above).",
    );
  }
  if (!trustOk) {
    console.log(
      "The server certificate was not rejected and trusted (see above).",
    );
  }
  process.exit(
    failed.length || st.passed !== st.total || !coverageOk || !trustOk ? 1 : 0,
  );
}

main().catch((e) => {
  console.error("ERROR: " + e.message);
  process.exit(2);
});
