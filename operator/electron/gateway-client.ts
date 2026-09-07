import type {
  EnvironmentCameraClipResult,
  EnvironmentCameraJobResult,
  EnvironmentCameraMediaPage,
  EnvironmentCameraSnapshotResult,
  EnvironmentCameraStateResult,
  EnvironmentCameraStopResult,
  FrameResult,
  GatewayClaimOptions,
  GatewayClaimResult,
  GatewayControlModeState,
  GatewayInputCommand,
  GatewayLocalInputResult,
  GatewayOperationResult,
  GatewayStatus,
  GatewayVideoModeChangeResult,
  GatewayVideoModesResult,
  PublicGatewayError,
} from "../shared/gateway-contract.js";

const TOKEN_PATTERN = /^[\x21-\x7e]{32,256}$/;
const LEASE_PATTERN = /^[0-9a-f]{32}$/;
const REQUEST_TIMEOUT_MS = 4_000;
const ENVIRONMENT_FRAME_REQUEST_TIMEOUT_MS = 35_000;
const VIDEO_MODE_REQUEST_TIMEOUT_MS = 65_000;
const MEDIA_ID_PATTERN = /^m_[0-9a-f]{32}$/;
const CAMERA_JOB_ID_PATTERN = /^j_[0-9a-f]{32}$/;
const CAMERA_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const VIDEO_MODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FRAME_HEADER_PATTERN = /^(0|[1-9][0-9]{0,9})$/;

interface GatewayControlModeWireState {
  active: boolean;
  restore_mode_id: string | null;
  restore_state?: "not_requested" | "restored" | "failed";
  error?: string;
}

interface GatewayClaimWireResult {
  ok: true;
  lease: string;
  ttl_ms: number;
  video?: GatewayStatus["video"];
  control_mode?: GatewayControlModeWireState;
}

interface GatewayOperationWireResult {
  ok: true;
  released?: boolean;
  result?: unknown;
  video?: GatewayStatus["video"];
  control_mode?: GatewayControlModeWireState;
}

function normalizeControlModeState(
  value: GatewayControlModeWireState | undefined,
): GatewayControlModeState | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value.active !== "boolean" ||
    (value.restore_mode_id !== null && !VIDEO_MODE_ID_PATTERN.test(value.restore_mode_id)) ||
    (value.restore_state !== undefined &&
      !["not_requested", "restored", "failed"].includes(value.restore_state)) ||
    (value.error !== undefined && !/^[a-z0-9_]{3,80}$/.test(value.error))
  ) {
    throw new GatewayClientError("invalid_control_mode_response");
  }
  return {
    active: value.active,
    restoreModeId: value.restore_mode_id,
    restoreState: value.restore_state,
    error: value.error,
  };
}

function normalizeOperationResult(payload: GatewayOperationWireResult): GatewayOperationResult {
  return {
    ok: true,
    released: payload.released,
    result: payload.result,
    video: payload.video,
    controlMode: normalizeControlModeState(payload.control_mode),
  };
}

function optionalFrameHeader(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (raw === null) return null;
  if (!FRAME_HEADER_PATTERN.test(raw)) {
    throw new GatewayClientError("invalid_frame_metadata", response.status);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new GatewayClientError("invalid_frame_metadata", response.status);
  }
  return value;
}

export class GatewayClientError extends Error {
  readonly publicError: PublicGatewayError;

  constructor(code: string, status: number | null = null) {
    super(code);
    this.name = "GatewayClientError";
    this.publicError = { code, status };
  }
}

function normalizedBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("NOOB_GATEWAY_URL must use http or https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("NOOB_GATEWAY_URL must not contain credentials, query, or fragment");
  }
  return url.toString().replace(/\/$/, "");
}

async function publicErrorFromResponse(response: Response): Promise<GatewayClientError> {
  let code = `http_${response.status}`;
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload.error === "string" && payload.error.length <= 80) {
      code = payload.error;
    }
  } catch {
    // The public error deliberately stays content-free.
  }
  return new GatewayClientError(code, response.status);
}

export class GatewayClient {
  readonly baseUrl: string;
  private token: string | null = null;
  private lease: string | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = normalizedBaseUrl(baseUrl);
  }

  get tokenConfigured(): boolean {
    return this.token !== null;
  }

  get hasLease(): boolean {
    return this.lease !== null;
  }

  setToken(token: string): void {
    if (!TOKEN_PATTERN.test(token)) {
      throw new GatewayClientError("invalid_token");
    }
    this.token = token;
    this.lease = null;
  }

  clearToken(): void {
    this.token = null;
    this.lease = null;
  }

  clearLease(): void {
    this.lease = null;
  }

  async status(): Promise<GatewayStatus> {
    return this.json<GatewayStatus>("/api/v1/status", { method: "GET" });
  }

  async frame(source: "target" | "environment" = "target"): Promise<FrameResult> {
    const path = source === "target" ? "/api/v1/frame.jpg" : "/api/v1/environment-camera/frame.jpg";
    const timeoutMs = source === "target" ? REQUEST_TIMEOUT_MS : ENVIRONMENT_FRAME_REQUEST_TIMEOUT_MS;
    const response = await this.request(path, { method: "GET" }, timeoutMs);
    const contentType = response.headers.get("content-type")?.split(";", 1)[0];
    if (contentType !== "image/jpeg") {
      throw new GatewayClientError("invalid_frame", response.status);
    }
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: "image/jpeg",
      sequence: optionalFrameHeader(response, "x-noob-frame-sequence"),
      generation: optionalFrameHeader(
        response,
        source === "target"
          ? "x-noob-video-generation"
          : "x-noob-environment-generation",
      ),
    };
  }

  async videoModes(): Promise<GatewayVideoModesResult> {
    return this.json<GatewayVideoModesResult>("/api/v1/video/modes", { method: "GET" });
  }

  async setVideoMode(
    modeId: string,
    expectedGeneration: number,
  ): Promise<GatewayVideoModeChangeResult> {
    if (!VIDEO_MODE_ID_PATTERN.test(modeId) || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      throw new GatewayClientError("invalid_video_mode_request");
    }
    return this.json<GatewayVideoModeChangeResult>(
      "/api/v1/video/mode",
      this.jsonRequest({ mode_id: modeId, expected_generation: expectedGeneration }),
      VIDEO_MODE_REQUEST_TIMEOUT_MS,
      "video_mode_unconfirmed",
    );
  }

  async stream(signal?: AbortSignal): Promise<Response> {
    return this.request("/api/v1/stream.mjpeg", { method: "GET", signal }, null);
  }

  async environmentStream(signal?: AbortSignal): Promise<Response> {
    return this.request("/api/v1/environment-camera/stream.mjpeg", { method: "GET", signal }, null);
  }

  async environmentMediaContent(mediaId: string, signal?: AbortSignal): Promise<Response> {
    if (!MEDIA_ID_PATTERN.test(mediaId)) throw new GatewayClientError("invalid_media_id");
    return this.request(`/api/v1/environment-camera/storage/${mediaId}/content`, { method: "GET", signal });
  }

  async environmentMediaFrame(mediaId: string, frameIndex: number, signal?: AbortSignal): Promise<Response> {
    if (!MEDIA_ID_PATTERN.test(mediaId) || !Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex > 149) {
      throw new GatewayClientError("invalid_environment_media_frame");
    }
    return this.request(
      `/api/v1/environment-camera/storage/${mediaId}/frames/${frameIndex}.jpg`,
      { method: "GET", signal },
    );
  }

  async setEnvironmentCamera(enabled: boolean, expectedGeneration: number): Promise<EnvironmentCameraStateResult> {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      throw new GatewayClientError("invalid_environment_camera_request");
    }
    return this.json<EnvironmentCameraStateResult>(
      "/api/v1/environment-camera/state",
      this.jsonRequest({ enabled, expected_generation: expectedGeneration }),
    );
  }

  async captureEnvironmentSnapshot(expectedGeneration: number): Promise<EnvironmentCameraSnapshotResult> {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      throw new GatewayClientError("invalid_environment_camera_request");
    }
    return this.json<EnvironmentCameraSnapshotResult>(
      "/api/v1/environment-camera/snapshot",
      this.jsonRequest({ expected_generation: expectedGeneration }),
    );
  }

  async listEnvironmentMedia(limit: number, cursor?: string): Promise<EnvironmentCameraMediaPage> {
    if (
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      (cursor !== undefined && !CAMERA_CURSOR_PATTERN.test(cursor))
    ) {
      throw new GatewayClientError("invalid_environment_media_request");
    }
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return this.json<EnvironmentCameraMediaPage>(
      `/api/v1/environment-camera/storage?${query.toString()}`,
      { method: "GET" },
    );
  }

  async startEnvironmentClip(durationSeconds: number, fps: number, expectedGeneration: number): Promise<EnvironmentCameraClipResult> {
    if (
      !Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 30 ||
      !Number.isSafeInteger(fps) || fps < 1 || fps > 5 ||
      durationSeconds * fps > 150 ||
      !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0
    ) throw new GatewayClientError("invalid_environment_clip_request");
    return this.json<EnvironmentCameraClipResult>(
      "/api/v1/environment-camera/clip",
      this.jsonRequest({ duration_seconds: durationSeconds, fps, expected_generation: expectedGeneration }),
    );
  }

  async getEnvironmentClipJob(jobId: string): Promise<EnvironmentCameraJobResult> {
    if (!CAMERA_JOB_ID_PATTERN.test(jobId)) throw new GatewayClientError("invalid_environment_clip_job");
    return this.json<EnvironmentCameraJobResult>(`/api/v1/environment-camera/jobs/${jobId}`, { method: "GET" });
  }

  async stopEnvironmentClip(jobId: string): Promise<EnvironmentCameraStopResult> {
    if (!CAMERA_JOB_ID_PATTERN.test(jobId)) throw new GatewayClientError("invalid_environment_clip_job");
    return this.json<EnvironmentCameraStopResult>(
      `/api/v1/environment-camera/jobs/${jobId}/stop`,
      this.jsonRequest(),
    );
  }

  async claim(options?: GatewayClaimOptions): Promise<GatewayClaimResult> {
    if (options !== undefined && (
      !VIDEO_MODE_ID_PATTERN.test(options.controlModeId) ||
      !Number.isSafeInteger(options.expectedVideoGeneration) ||
      options.expectedVideoGeneration < 0
    )) {
      throw new GatewayClientError("invalid_control_mode_request");
    }
    const request = options === undefined
      ? {}
      : {
          control_mode_id: options.controlModeId,
          expected_video_generation: options.expectedVideoGeneration,
        };
    const payload = await this.json<GatewayClaimWireResult>(
      "/api/v1/control/claim",
      this.jsonRequest(request),
      options === undefined ? REQUEST_TIMEOUT_MS : VIDEO_MODE_REQUEST_TIMEOUT_MS,
      options === undefined ? "gateway_unreachable" : "control_claim_unconfirmed",
    );
    if (!LEASE_PATTERN.test(payload.lease) || !Number.isFinite(payload.ttl_ms)) {
      throw new GatewayClientError("invalid_claim_response");
    }
    this.lease = payload.lease;
    return {
      ok: true,
      ttlMs: payload.ttl_ms,
      video: payload.video,
      controlMode: normalizeControlModeState(payload.control_mode),
    };
  }

  async renew(): Promise<GatewayClaimResult> {
    const payload = await this.leaseJson<{ ok: true; ttl_ms: number }>(
      "/api/v1/control/renew",
      this.jsonRequest(),
    );
    return { ok: true, ttlMs: payload.ttl_ms };
  }

  async release(): Promise<GatewayOperationResult> {
    const payload = await this.leaseJson<GatewayOperationWireResult>(
      "/api/v1/control/release",
      this.jsonRequest(),
    );
    const result = normalizeOperationResult(payload);
    if (payload.ok !== true || result.released !== true || result.controlMode?.active === true) {
      throw new GatewayClientError("invalid_release_response");
    }
    this.lease = null;
    return result;
  }

  async input(command: GatewayInputCommand): Promise<GatewayOperationResult> {
    return this.leaseJson<GatewayOperationResult>(
      "/api/v1/input",
      this.jsonRequest(command),
    );
  }

  async releaseAll(): Promise<GatewayOperationResult> {
    const payload = await this.json<GatewayOperationWireResult>(
      "/api/v1/release-all",
      this.jsonRequest(),
    );
    const result = normalizeOperationResult(payload);
    if (payload.ok !== true || result.released !== true || result.controlMode?.active === true) {
      throw new GatewayClientError("invalid_release_response");
    }
    this.lease = null;
    return result;
  }

  async armLocalInput(): Promise<GatewayLocalInputResult> {
    return this.json<GatewayLocalInputResult>(
      "/api/v1/local-input/arm",
      this.jsonRequest(),
    );
  }

  async disarmLocalInput(): Promise<GatewayLocalInputResult> {
    return this.json<GatewayLocalInputResult>(
      "/api/v1/local-input/disarm",
      this.jsonRequest(),
    );
  }

  private jsonRequest(body: object = {}): RequestInit {
    return {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  private async leaseJson<T>(path: string, init: RequestInit): Promise<T> {
    if (this.lease === null) {
      throw new GatewayClientError("lease_required", 409);
    }
    const headers = new Headers(init.headers);
    headers.set("X-NOOB-Lease", this.lease);
    try {
      return await this.json<T>(path, { ...init, headers });
    } catch (error) {
      if (
        error instanceof GatewayClientError &&
        (error.publicError.code === "lease_invalid" || error.publicError.code === "lease_required")
      ) {
        this.lease = null;
      }
      throw error;
    }
  }

  private async json<T>(
    path: string,
    init: RequestInit,
    timeoutMs = REQUEST_TIMEOUT_MS,
    timeoutErrorCode = "gateway_unreachable",
  ): Promise<T> {
    const response = await this.request(path, init, timeoutMs, timeoutErrorCode);
    try {
      return (await response.json()) as T;
    } catch {
      throw new GatewayClientError("invalid_json", response.status);
    }
  }

  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number | null = REQUEST_TIMEOUT_MS,
    timeoutErrorCode = "gateway_unreachable",
  ): Promise<Response> {
    if (this.token === null) {
      throw new GatewayClientError("token_required", 401);
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    headers.set(
      "Accept",
      path.endsWith(".jpg")
        ? "image/jpeg"
        : path.endsWith(".mjpeg")
          ? "multipart/x-mixed-replace"
          : "application/json",
    );

    const timeoutSignal = init.signal === undefined && timeoutMs !== null
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const signal = init.signal ?? timeoutSignal;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers,
        signal,
        cache: "no-store",
      });
    } catch {
      if (timeoutSignal?.aborted === true) {
        throw new GatewayClientError(timeoutErrorCode);
      }
      throw new GatewayClientError("gateway_unreachable");
    }
    if (!response.ok) {
      throw await publicErrorFromResponse(response);
    }
    return response;
  }
}
