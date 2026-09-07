import { useCallback, useEffect, useRef, useState } from "react";
import { noobApi } from "../api/noob-client";

interface FrameFeed {
  imageSource: string | null;
  usingFrameFallback: boolean;
  markStreamFailed: () => void;
  resetStream: () => void;
}

export const STREAM_RETRY_MS = 2_000;
export const FRAME_FALLBACK_IDLE_MS = 400;
export const FRAME_FALLBACK_CONTROL_MS = 16;

export function useFrameFeed(
  authenticated: boolean,
  streamUrl: string,
  streamGeneration: number,
  viewerCount: number | null,
  source: "target" | "environment" = "target",
  controlModeActive = false,
): FrameFeed {
  const [usingFrameFallback, setUsingFrameFallback] = useState(false);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [streamAttempt, setStreamAttempt] = useState(0);
  const previousFrameUrl = useRef<string | null>(null);
  const previousFrameIdentity = useRef<{ generation: number | null; sequence: number } | null>(null);
  const forceLatestFrame = authenticated && source === "target" && controlModeActive;
  const useLatestFrame = usingFrameFallback || forceLatestFrame;

  useEffect(() => {
    setUsingFrameFallback(false);
    setFrameUrl(null);
    setStreamAttempt(0);
    previousFrameIdentity.current = null;
    if (previousFrameUrl.current !== null) {
      URL.revokeObjectURL(previousFrameUrl.current);
      previousFrameUrl.current = null;
    }
  }, [authenticated, streamGeneration, streamUrl]);

  useEffect(() => {
    // Electron can retain a failed MJPEG <img> without firing an error after the
    // gateway process rolls over. Zero server-side viewers is the bounded,
    // content-free liveness signal that forces a genuinely new protocol fetch.
    if (
      !authenticated ||
      streamUrl.length === 0 ||
      forceLatestFrame ||
      (!usingFrameFallback && viewerCount !== 0)
    ) return undefined;

    const timer = window.setTimeout(() => {
      setStreamAttempt((current) => current + 1);
      setUsingFrameFallback(false);
    }, STREAM_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [authenticated, forceLatestFrame, streamAttempt, streamUrl, usingFrameFallback, viewerCount]);

  useEffect(() => {
    if (!authenticated || !useLatestFrame) return undefined;
    let cancelled = false;
    let timer: number | undefined;

    const poll = async () => {
      try {
        const frame = await noobApi.frame(source);
        if (cancelled) return;
        if (frame.generation !== null && frame.generation !== streamGeneration) return;
        if (frame.sequence !== null) {
          const identity = previousFrameIdentity.current;
          if (
            identity !== null &&
            identity.generation === frame.generation &&
            identity.sequence === frame.sequence
          ) return;
          // Requests are strictly sequential, so a lower sequence is a
          // gateway restart epoch rather than an out-of-order response.
          previousFrameIdentity.current = {
            generation: frame.generation,
            sequence: frame.sequence,
          };
        }
        const bytes = new Uint8Array(frame.bytes.byteLength);
        bytes.set(frame.bytes);
        const url = URL.createObjectURL(new Blob([bytes.buffer], { type: frame.contentType }));
        const oldUrl = previousFrameUrl.current;
        previousFrameUrl.current = url;
        setFrameUrl(url);
        if (oldUrl !== null) URL.revokeObjectURL(oldUrl);
      } catch {
        // The status surface reports degradation; frame bytes and errors are never logged.
      } finally {
        if (!cancelled) {
          timer = window.setTimeout(
            poll,
            controlModeActive ? FRAME_FALLBACK_CONTROL_MS : FRAME_FALLBACK_IDLE_MS,
          );
        }
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [authenticated, controlModeActive, source, streamGeneration, useLatestFrame]);

  useEffect(
    () => () => {
      if (previousFrameUrl.current !== null) {
        URL.revokeObjectURL(previousFrameUrl.current);
      }
    },
    [],
  );

  const markStreamFailed = useCallback(() => setUsingFrameFallback(true), []);
  const resetStream = useCallback(() => setUsingFrameFallback(false), []);
  const streamSource = authenticated && streamUrl
    ? `${streamUrl}${streamUrl.includes("?") ? "&" : "?"}generation=${streamGeneration}&attempt=${streamAttempt}`
    : null;

  return {
    imageSource: useLatestFrame ? frameUrl : streamSource,
    usingFrameFallback: useLatestFrame,
    markStreamFailed,
    resetStream,
  };
}
