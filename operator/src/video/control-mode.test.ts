import { describe, expect, it, vi } from "vitest";
import type { VideoMode } from "../../shared/gateway-contract";
import {
  readControlModePreference,
  selectLowLatencyVideoMode,
  writeControlModePreference,
} from "./control-mode";

function mode(
  id: string,
  width: number,
  height: number,
  fps: number,
  validated = true,
): VideoMode {
  return {
    id,
    label: id,
    width,
    height,
    fps,
    pixel_format: "MJPG",
    max_frame_bytes: width * height * 2,
    validated,
  };
}

describe("Control Mode profile selection", () => {
  it("prefers an explicitly designated Control Mode over legacy heuristics", () => {
    const designated = { ...mode("720p60-control", 1280, 720, 60), control_mode: true };
    expect(selectLowLatencyVideoMode([
      mode("experimental-120", 1920, 1080, 120),
      designated,
    ])).toEqual(designated);
  });

  it("does not infer Control Mode from an older catalog without explicit metadata", () => {
    expect(selectLowLatencyVideoMode([
      mode("720p20", 1280, 720, 20),
      mode("1080p30", 1920, 1080, 30),
      mode("720p30", 1280, 720, 30),
      mode("unvalidated-60", 640, 480, 60, false),
    ])).toBeNull();
  });

  it("returns null rather than selecting an unvalidated profile", () => {
    expect(selectLowLatencyVideoMode([mode("lab", 640, 480, 60, false)])).toBeNull();
  });
});

describe("Control Mode preference", () => {
  it("defaults on and round-trips the versioned preference", () => {
    expect(readControlModePreference(null)).toBe(true);
    expect(readControlModePreference({ getItem: () => null })).toBe(true);
    expect(readControlModePreference({ getItem: () => "disabled" })).toBe(false);

    const setItem = vi.fn();
    writeControlModePreference({ setItem }, false);
    writeControlModePreference({ setItem }, true);
    expect(setItem).toHaveBeenNthCalledWith(1, "noob.operator.control-mode.v1", "disabled");
    expect(setItem).toHaveBeenNthCalledWith(2, "noob.operator.control-mode.v1", "enabled");
  });

  it("fails open when sandboxed storage is unavailable", () => {
    expect(readControlModePreference({
      getItem: () => {
        throw new Error("denied");
      },
    })).toBe(true);
    expect(() => writeControlModePreference({
      setItem: () => {
        throw new Error("denied");
      },
    }, false)).not.toThrow();
  });
});
