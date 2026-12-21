"use strict";

/**
 * Ports for the servers and sockets the tests open.
 *
 * They lie below 32768, a range no OS hands out as the local port of an
 * outgoing connection (ephemeral ports: Linux 32768–60999, macOS and
 * Windows 49152–65535). The tests used to pick random ports in the 45000s
 * and 49000s, and now and then a test server's listen() failed with
 * EADDRINUSE because a client socket of an earlier test held that port.
 *
 * Every test file gets its own block of 200 ports, so files never share
 * one; testPort() returns a random port among the first 50 of the block,
 * which leaves room for fixed offsets (base + 100, ...).
 */

const BLOCK = 200;
const FIRST = 20000;

const FILES = [
  "browse-client-method-arguments",
  "integration-alarm-acknowledge",
  "integration-browse-continuation",
  "integration-company-ca",
  "integration-connection-control",
  "integration-datatypes",
  "integration-discovery",
  "integration-history",
  "integration-offline-at-deploy",
  "integration-operation-limits",
  "integration-overload",
  "integration-redeploy",
  "integration-reverse-connect",
  "integration-server-restart",
  "integration-server-security",
  "integration-server-flow",
  "integration-server-trust",
  "integration-session-retry",
  "integration-subscription-filters",
  "multi-consumer-reconnect",
  "opcua-server-addmethod",
  "opcua-server-setvalue",
  "pki-lock",
  "pubsub-redeploy",
  "pubsub-roundtrip",
];

function testPort(file) {
  const index = FILES.indexOf(file);
  if (index < 0) throw new Error(`test-port: no block for "${file}"`);
  return FIRST + index * BLOCK + Math.floor(Math.random() * 50);
}

module.exports = { testPort };
