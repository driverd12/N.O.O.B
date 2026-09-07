import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noobApi } from "../api/noob-client";
import {
  FRAME_FALLBACK_CONTROL_MS,
  FRAME_FALLBACK_IDLE_MS,
  STREAM_RETRY_MS,
  useFrameFeed,
} from "./useFrameFeed";

describe("useFrameFeed restart recovery", () => {
  let objectUrlIndex = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    objectUrlIndex = 0;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => `blob:noob-frame-${objectUrlIndex++}`),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("issues a fresh stream request when a ready gateway reports zero viewers", () => {
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 4, 0),
    );
    const initialSource = result.current.imageSource;

    expect(initialSource).toBe("noob://gateway/stream?generation=4&attempt=0");
    act(() => vi.advanceTimersByTime(STREAM_RETRY_MS));

    expect(result.current.usingFrameFallback).toBe(false);
    expect(result.current.imageSource).toBe("noob://gateway/stream?generation=4&attempt=1");
    expect(result.current.imageSource).not.toBe(initialSource);
    unmount();
  });

  it("keeps the still-frame fallback visible until a bounded fresh-stream retry", async () => {
    vi.spyOn(noobApi, "frame").mockResolvedValue({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      contentType: "image/jpeg",
      sequence: 17,
      generation: 8,
    });
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 8, 1),
    );

    act(() => result.current.markStreamFailed());
    await act(async () => Promise.resolve());

    expect(result.current.usingFrameFallback).toBe(true);
    expect(result.current.imageSource).toBe("blob:noob-frame-0");
    act(() => vi.advanceTimersByTime(STREAM_RETRY_MS - 1));
    expect(result.current.usingFrameFallback).toBe(true);

    act(() => vi.advanceTimersByTime(1));
    expect(result.current.usingFrameFallback).toBe(false);
    expect(result.current.imageSource).toBe("noob://gateway/stream?generation=8&attempt=1");
    unmount();
  });

  it("does not churn a stream while the gateway reports an attached viewer", () => {
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 2, 1),
    );
    const initialSource = result.current.imageSource;

    act(() => vi.advanceTimersByTime(STREAM_RETRY_MS * 3));

    expect(result.current.imageSource).toBe(initialSource);
    unmount();
  });

  it("uses the selected environmental source for still-frame fallback", async () => {
    const frame = vi.spyOn(noobApi, "frame").mockResolvedValue({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      contentType: "image/jpeg",
      sequence: 3,
      generation: 5,
    });
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/environment-stream", 5, 1, "environment"),
    );

    act(() => result.current.markStreamFailed());
    await act(async () => Promise.resolve());

    expect(frame).toHaveBeenCalledWith("environment");
    expect(result.current.imageSource).toBe("blob:noob-frame-0");
    unmount();
  });

  it("polls fallback frames at Control Mode cadence without overlapping requests", async () => {
    let resolveFrame!: (value: {
      bytes: Uint8Array;
      contentType: "image/jpeg";
      sequence: number;
      generation: number;
    }) => void;
    const frame = vi.spyOn(noobApi, "frame").mockImplementation(() => new Promise((resolve) => {
      resolveFrame = resolve;
    }));
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 9, 1, "target", true),
    );

    act(() => result.current.markStreamFailed());
    await act(async () => Promise.resolve());
    expect(frame).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(FRAME_FALLBACK_CONTROL_MS * 4));
    expect(frame).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFrame({
        bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        contentType: "image/jpeg",
        sequence: 21,
        generation: 9,
      });
      await Promise.resolve();
    });
    act(() => vi.advanceTimersByTime(FRAME_FALLBACK_CONTROL_MS - 1));
    expect(frame).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(frame).toHaveBeenCalledTimes(2);

    unmount();
  });

  it("uses latest-frame polling immediately in Control Mode without waiting for MJPEG failure", async () => {
    const frame = vi.spyOn(noobApi, "frame").mockResolvedValue({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      contentType: "image/jpeg",
      sequence: 30,
      generation: 11,
    });
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 11, 1, "target", true),
    );

    await act(async () => Promise.resolve());

    expect(frame).toHaveBeenCalledOnce();
    expect(result.current.usingFrameFallback).toBe(true);
    expect(result.current.imageSource).toBe("blob:noob-frame-0");
    unmount();
  });

  it("accepts a lower sequential frame identity as a gateway restart epoch", async () => {
    const frame = vi.spyOn(noobApi, "frame")
      .mockResolvedValueOnce({
        bytes: new Uint8Array([0xff, 0xd8, 0x09, 0xff, 0xd9]),
        contentType: "image/jpeg",
        sequence: 9,
        generation: 12,
      })
      .mockResolvedValueOnce({
        bytes: new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]),
        contentType: "image/jpeg",
        sequence: 1,
        generation: 12,
      });
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 12, 1, "target", true),
    );

    await act(async () => Promise.resolve());
    expect(result.current.imageSource).toBe("blob:noob-frame-0");
    act(() => vi.advanceTimersByTime(FRAME_FALLBACK_CONTROL_MS));
    await act(async () => Promise.resolve());

    expect(frame).toHaveBeenCalledTimes(2);
    expect(result.current.imageSource).toBe("blob:noob-frame-1");
    unmount();
  });

  it("retains the bounded idle fallback cadence", async () => {
    const frame = vi.spyOn(noobApi, "frame").mockResolvedValue({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      contentType: "image/jpeg",
      sequence: 22,
      generation: 9,
    });
    const { result, unmount } = renderHook(() =>
      useFrameFeed(true, "noob://gateway/stream", 10, 1),
    );
    act(() => result.current.markStreamFailed());
    await act(async () => Promise.resolve());
    expect(frame).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(FRAME_FALLBACK_IDLE_MS - 1));
    expect(frame).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(frame).toHaveBeenCalledTimes(2);
    unmount();
  });
});
