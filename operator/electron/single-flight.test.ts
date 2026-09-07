import { describe, expect, it, vi } from "vitest";
import { SingleFlightTask } from "./single-flight.js";

describe("SingleFlightTask", () => {
  it("shares one active recovery operation across concurrent callers", async () => {
    let finish: (() => void) | null = null;
    const operation = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const gate = new SingleFlightTask();

    const first = gate.run(operation);
    const second = gate.run(operation);

    expect(first).toBe(second);
    expect(gate.running).toBe(true);
    await Promise.resolve();
    expect(operation).toHaveBeenCalledTimes(1);
    finish?.();
    await Promise.all([first, second]);
    expect(gate.running).toBe(false);
  });

  it("clears a failed operation so a later health poll can retry", async () => {
    const gate = new SingleFlightTask();
    await expect(gate.run(async () => {
      throw new Error("offline");
    })).rejects.toThrow("offline");

    const recovered = vi.fn(async () => undefined);
    await gate.run(recovered);

    expect(recovered).toHaveBeenCalledTimes(1);
    expect(gate.running).toBe(false);
  });

  it("lets shutdown and explicit device switches await active recovery", async () => {
    let finish: (() => void) | null = null;
    const gate = new SingleFlightTask();
    const recovery = gate.run(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const settled = gate.settle();
    let didSettle = false;
    void settled.then(() => {
      didSettle = true;
    });

    await Promise.resolve();
    expect(didSettle).toBe(false);
    finish?.();
    await Promise.all([recovery, settled]);
    expect(didSettle).toBe(true);
  });
});
