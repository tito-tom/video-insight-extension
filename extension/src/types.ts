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
