import { describe, expect, it } from "vitest";
import { TurnLock } from "../src/lock.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe("TurnLock", () => {
  it("runs work one turn at a time, in the order it arrived", async () => {
    const lock = new TurnLock();
    const seen: string[] = [];
    const job = (name: string, waits: number) =>
      lock.with(async () => {
        seen.push(`${name} in`);
        for (let n = 0; n < waits; n++) await tick();
        seen.push(`${name} out`);
        return name;
      });
    const results = await Promise.all([job("a", 3), job("b", 1), job("c", 0)]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(seen).toEqual(["a in", "a out", "b in", "b out", "c in", "c out"]);
  });

  it("gives the next caller its turn after a failure, and passes the failure on", async () => {
    const lock = new TurnLock();
    const failed = lock.with(async () => {
      throw new Error("broke");
    });
    const after = lock.with(async () => "still runs");
    await expect(failed).rejects.toThrow("broke");
    await expect(after).resolves.toBe("still runs");
  });

  it("lets a holder end its turn by hand", async () => {
    const lock = new TurnLock();
    const leave = await lock.enter();
    let second = false;
    const waiting = lock.enter().then((done) => {
      second = true;
      done();
    });
    await tick();
    expect(second).toBe(false);
    leave();
    await waiting;
    expect(second).toBe(true);
  });
});
