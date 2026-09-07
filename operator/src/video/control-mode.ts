import type { VideoMode } from "../../shared/gateway-contract";

const CONTROL_MODE_PREFERENCE_KEY = "noob.operator.control-mode.v1";

export function selectLowLatencyVideoMode(modes: VideoMode[]): VideoMode | null {
  const candidates = modes.filter((mode) => mode.validated && mode.control_mode === true);
  let selected: VideoMode | null = null;
  for (const mode of candidates) {
    if (
      selected === null ||
      mode.fps > selected.fps ||
      (mode.fps === selected.fps && mode.width * mode.height < selected.width * selected.height) ||
      (mode.fps === selected.fps &&
        mode.width * mode.height === selected.width * selected.height &&
        mode.max_frame_bytes < selected.max_frame_bytes) ||
      (mode.fps === selected.fps &&
        mode.width * mode.height === selected.width * selected.height &&
        mode.max_frame_bytes === selected.max_frame_bytes &&
        mode.id.localeCompare(selected.id) < 0)
    ) {
      selected = mode;
    }
  }
  return selected;
}

export function readControlModePreference(storage: Pick<Storage, "getItem"> | null): boolean {
  if (storage === null) return true;
  try {
    return storage.getItem(CONTROL_MODE_PREFERENCE_KEY) !== "disabled";
  } catch {
    return true;
  }
}

export function writeControlModePreference(
  storage: Pick<Storage, "setItem"> | null,
  enabled: boolean,
): void {
  if (storage === null) return;
  try {
    storage.setItem(CONTROL_MODE_PREFERENCE_KEY, enabled ? "enabled" : "disabled");
  } catch {
    // A denied storage write must not prevent safe control operation.
  }
}
