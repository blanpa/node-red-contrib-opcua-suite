"use strict";

const { expect } = require("chai");
const {
  withDeadline,
  current,
  timeLeft,
  untilDeadline,
} = require("../lib/message-deadline");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("message deadline", function () {
  it("has no deadline outside a message", async function () {
    expect(current()).to.equal(undefined);
    expect(timeLeft()).to.equal(Infinity);
    expect(await untilDeadline(Promise.resolve(7), "x")).to.equal(7);
  });

  it("follows the message through awaits", async function () {
    await withDeadline(1000, async () => {
      await sleep(20);
      expect(timeLeft()).to.be.within(900, 990);
      expect(current().sent).to.equal(false);
    });
  });

  it("gives up waiting when the message's time is up; the wait goes on", async function () {
    let finished = false;
    const slow = sleep(150).then(() => {
      finished = true;
    });
    const t0 = Date.now();
    const error = await withDeadline(50, () =>
      untilDeadline(slow, "connection to the server"),
    ).catch((e) => e);
    expect(error.message).to.equal(
      "No connection to the server within 50ms of the message arriving",
    );
    expect(Date.now() - t0).to.be.below(120);
    await slow;
    expect(finished).to.equal(true);
  });

  it("keeps two messages apart", async function () {
    const seen = [];
    await Promise.all([
      withDeadline(1000, async () => {
        await sleep(10);
        seen.push(Math.round(timeLeft() / 1000));
      }),
      withDeadline(5000, async () => {
        await sleep(10);
        seen.push(Math.round(timeLeft() / 1000));
      }),
    ]);
    expect(seen.sort()).to.deep.equal([1, 5]);
  });
});
