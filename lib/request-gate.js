"use strict";

/**
 * Overload guard for the requests of one session.
 *
 * Without it every message went to the server at once. A server slower than
 * the flow (polled every 100 ms, able to answer once a second) queued them
 * all, every answer took longer than the one before, and once they ran into
 * the operation timeout the connection counted as dead and the session was
 * replaced: the most expensive thing to ask of a server that is already
 * overloaded. The messages arriving meanwhile waited for that reconnect and
 * were all answered at once, tens of seconds late, when the server recovered.
 *
 * The gate keeps the number of requests the server works on at the level at
 * which it still answers in time, and learns that level from the answer
 * times, the way TCP finds the speed of a link:
 *  - an answer slower than a quarter of the timeout, a timeout or a "too
 *    busy" answer halves the limit (at most once per answer time);
 *  - a fast answer raises it slowly again, up to `max`.
 * Requests beyond the limit wait their turn. A request that would wait longer
 * than half the timeout fails at once with an error that says so and is never
 * sent: the server only gets work it can finish, the flow learns of the
 * overload right away, and no answer arrives after the timeout.
 */
class RequestGate {
  constructor({ timeoutMs = 10000, initial = 8, max = 64 } = {}) {
    this.timeoutMs = timeoutMs;
    this.max = max;
    this.limit = Math.min(initial, max);
    this.inFlight = 0;
    this.queue = [];
    this.latency = null; // moving average of answer times, ms
    this._lastDecrease = 0;
  }

  /** Answer time above which the server counts as overloaded. */
  get target() {
    return this.timeoutMs / 4;
  }

  /** Longest a request may wait for its turn before it fails unsent. */
  get waitBudget() {
    return this.timeoutMs / 2;
  }

  get slots() {
    return Math.max(1, Math.floor(this.limit));
  }

  /** Expected wait of a request queued now, from the recent answer times. */
  expectedWait() {
    if (!this.latency) return 0;
    return ((this.queue.length + 1) / this.slots) * this.latency;
  }

  /**
   * Resolves when the request may be sent; rejects with a "Server busy"
   * error when it would have to wait longer than `maxWait` (default: the
   * wait budget).
   */
  enter(label, maxWait = this.waitBudget) {
    if (this.inFlight < this.slots && this.queue.length === 0) {
      this.inFlight++;
      return Promise.resolve();
    }
    if (this.expectedWait() > maxWait) {
      return Promise.reject(this._busy(label));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      waiter.timer = setTimeout(() => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        reject(this._busy(label));
      }, maxWait);
      this.queue.push(waiter);
    });
  }

  /**
   * Called once per request that entered, when it is answered or failed.
   * `congested`: it timed out or the server said it is too busy.
   */
  leave(latencyMs, congested) {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.latency =
      this.latency === null ? latencyMs : 0.8 * this.latency + 0.2 * latencyMs;
    const now = Date.now();
    if (congested || latencyMs > this.target) {
      if (now - this._lastDecrease > Math.max(latencyMs, 100)) {
        this.limit = Math.max(1, this.limit / 2);
        this._lastDecrease = now;
      }
    } else if (latencyMs < this.target / 2) {
      this.limit = Math.min(this.max, this.limit + 1 / this.limit);
    }
    while (this.queue.length && this.inFlight < this.slots) {
      const waiter = this.queue.shift();
      clearTimeout(waiter.timer);
      this.inFlight++;
      waiter.resolve();
    }
  }

  _busy(label) {
    const error = new Error(
      `Server busy: ${label} not sent (${this.inFlight} requests in progress, ` +
        `${this.queue.length} waiting, answers take about ` +
        `${Math.round(this.latency || 0)} ms)`,
    );
    error.code = "SERVER_BUSY";
    return error;
  }
}

module.exports = { RequestGate };
