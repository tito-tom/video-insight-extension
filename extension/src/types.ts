export type Mode = "whodunnit" | "learn" | "generic";

export type VideoRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type VideoState = {
  found: boolean;
  title: string;
  url: string;
  currentTime: number;
  duration: number;
  paused: boolean;
  videoWidth: number;
  videoHeight: number;
  rectArea: number;
  rect: VideoRect;
  isIframe: boolean;
};

export type CaptureMethod = "canvas" | "tab-crop";

export type CapturedFrame = {
  id: string;
  timestamp: number;
  width: number;
  height: number;
  dataUrl: string;
  method: CaptureMethod;
  sizeKB: number;
};

export type CaptureFrameResponse =
  | {
      ok: true;
      frame: CapturedFrame;
    }
  | {
      ok: false;
      reason: "tainted" | "no-video" | "not-ready" | "error";
      message: string;
    };

export type SeekWaitResponse =
  | {
      ok: true;
      currentTime: number;
      rect: VideoRect;
      videoWidth: number;
      videoHeight: number;
    }
  | {
      ok: false;
      message: string;
    };

export type WindowCaptureStateResponse =
  | {
      ok: true;
      currentTime: number;
      paused: boolean;
      muted: boolean;
    }
  | {
      ok: false;
      message: string;
    };

export type WhoDunnitContext = {
  day: string | null;
  camera: string | null;
  clockTime: string | null;
  rawMetaLine: string | null;
  transcriptLines: string[];
  activeTranscriptLine: string | null;
};

// --- Backend API types ---

export type VisibilityLevel = "clear" | "partial" | "ambiguous";
export type EventStatus = "accepted" | "needs_review" | "rejected";

export type BackendFramePayload = {
  frame_id: number;
  timestamp_sec: number;
  image_b64: string;
};

export type WindowAnalyzePayload = {
  video_id?: string | null;
  title: string;
  source_url?: string | null;
  window_index: number;
  window_start_sec: number;
  window_end_sec: number;
  context_note?: string | null;
  model?: string | null;
  frames: BackendFramePayload[];
};

export type VlmModelOption = {
  id: string;
  label: string;
};

export type ModelsListResponse = {
  default_model: string;
  models: VlmModelOption[];
};

export type BackendEvent = {
  id: number;
  video_id: string;
  window_id: number;
  event_label: string;
  visual_evidence: string;
  start_sec: number;
  end_sec: number;
  evidence_frame_ids: number[];
  visibility: VisibilityLevel;
  self_confidence: number;
  status: EventStatus;
  filter_reason: string | null;
  overlap_supported: boolean;
  reviewer_note: string | null;
  created_at: string;
};

export type WindowResultOut = {
  window_id: number;
  video_id: string;
  window_index: number;
  start_sec: number;
  end_sec: number;
  is_static: boolean;
  mean_frame_diff: number;
  has_notable_activity: boolean;
  vlm_model?: string | null;
  raw_refusal: string | null;
  events: BackendEvent[];
};

export type BackendApiResponse<T> =
  | { ok: true; data: T }
  | { ok: false; status?: number; message: string };
