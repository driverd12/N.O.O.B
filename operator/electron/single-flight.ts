/**
 * Serialize one recovery operation without retaining its result.
 *
 * Every concurrent caller observes the same promise. The slot is released
 * after either success or failure so a later health poll can try again.
 */
export class SingleFlightTask {
  private active: Promise<void> | null = null;

  get running(): boolean {
    return this.active !== null;
  }

  run(operation: () => Promise<void>): Promise<void> {
    if (this.active !== null) return this.active;
    const pending = Promise.resolve().then(operation);
    const tracked = pending.finally(() => {
      if (this.active === tracked) this.active = null;
    });
    this.active = tracked;
    return tracked;
  }

  async settle(): Promise<void> {
    const active = this.active;
    if (active !== null) await active;
  }
}
