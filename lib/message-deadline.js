"use strict";

/**
 * The time a message has left to get its value or error.
 *
 * A message that waits for a connection, for its turn at the request gate or
 * for a retry after a lost connection used to start each of these waits with
 * the full operation timeout again. On an overloaded server that added up:
 * a read that timed out was sent again after a reconnect, and its answer came
 * back 25 to 50 s after the message arrived. With a deadline per message,
 * every wait and the first request share one budget, so a message gets its
 * value or an error within the operation timeout.
 *
 * Carried with AsyncLocalStorage, so the client manager sees the deadline of
 * the message whose operation it runs without passing it through every call.
 */

const { AsyncLocalStorage } = require("async_hooks");

const storage = new AsyncLocalStorage();

/** Runs fn() for a message that must be answered within `ms`. */
function withDeadline(ms, fn) {
  return storage.run({ deadline: Date.now() + ms, ms, sent: false }, fn);
}

/** The current message's budget, or undefined outside withDeadline(). */
function current() {
  return storage.getStore();
}

/** Milliseconds the current message has left; Infinity outside of one. */
function timeLeft() {
  const message = storage.getStore();
  return message ? message.deadline - Date.now() : Infinity;
}

/**
 * Settles like `promise`, or rejects when the current message's time is up
 * first. `promise` itself goes on (a shared connect keeps running for the
 * messages after this one).
 */
function untilDeadline(promise, what) {
  const message = storage.getStore();
  if (!message) return promise;
  const expired = () =>
    new Error(`No ${what} within ${message.ms}ms of the message arriving`);
  const left = message.deadline - Date.now();
  if (left <= 0) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(expired());
  }
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(expired()), left);
    }),
  ]).finally(() => clearTimeout(timer));
}

module.exports = { withDeadline, current, timeLeft, untilDeadline };
