/**
 * Hands out turns in the order callers arrive. A caller's turn starts once every earlier turn
 * has ended, however that turn ended, so one failure never holds up the callers after it.
 */
export class TurnLock {
  private last: Promise<void> = Promise.resolve();

  /** Waits for this caller's turn; calling the function it gives back ends the turn. */
  async enter(): Promise<() => void> {
    let leave = () => {};
    const mine = new Promise<void>((resolve) => {
      leave = resolve;
    });
    const before = this.last;
    this.last = before.then(() => mine);
    await before;
    return leave;
  }

  /** Runs `work` in a turn of its own, ending the turn when `work` settles. */
  async with<T>(work: () => Promise<T>): Promise<T> {
    const leave = await this.enter();
    try {
      return await work();
    } finally {
      leave();
    }
  }
}
