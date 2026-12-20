"use strict";

/**
 * Reverse Connect (OPC 10000-6, 7.1.3): the server dials the client.
 *
 * A PLC behind a firewall or in a DMZ often may open connections but not
 * accept them. With Reverse Connect Node-RED listens on a port and the
 * server connects to it, sending a ReverseHello; the secure channel and
 * session then run over that connection as usual.
 *
 * Several endpoints may share one port: one listener per port is kept while
 * any endpoint uses it, and each endpoint waits for the server it names by
 * ApplicationUri (any server, when it names none).
 */

const { ClientReverseConnect } = require("node-opcua");

const listeners = new Map();

/** The listener on `port`, started on first use. */
async function acquireListener(port) {
  let entry = listeners.get(port);
  if (!entry) {
    const listener = new ClientReverseConnect({
      connectionUrl: `opc.tcp://0.0.0.0:${port}`,
    });
    entry = { listener, refs: 0, started: listener.start() };
    listeners.set(port, entry);
    entry.started.catch(() => {
      if (listeners.get(port) === entry) listeners.delete(port);
    });
  }
  entry.refs++;
  try {
    await entry.started;
  } catch (error) {
    entry.refs--;
    throw new Error(
      `Reverse Connect cannot listen on port ${port}: ${error.message}`,
    );
  }
  return entry.listener;
}

/** Stops the listener on `port` when no endpoint uses it any more. */
async function releaseListener(port) {
  const entry = listeners.get(port);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;
  listeners.delete(port);
  await entry.listener.stop().catch(() => {});
}

/** Valid listen port of an endpoint configuration, or null when off. */
function reversePort(value) {
  const port = parseInt(value, 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

module.exports = { acquireListener, releaseListener, reversePort };
