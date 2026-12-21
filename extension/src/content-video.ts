import type {
  CaptureFrameResponse,
  SeekWaitResponse,
  VideoState,
  WindowCaptureStateResponse,
} from "./types";

function getActiveVideo(): HTMLVideoElement | null {
  const videos = Array.from(document.querySelectorAll("video"));
  let best: HTMLVideoElement | null = null;
  let bestArea = 0;

  for (const v of videos) {
    const rect = v.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area > bestArea && area > 2000) {
      bestArea = area;
      best = v;
    }
  }
  return best;
}

function readState(video: HTMLVideoElement): VideoState {
  const rect = video.getBoundingClientRect();
  return {
    found: true,
    title: document.title,
    url: window.location.href,
    currentTime: video.currentTime,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    paused: video.paused,
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    rectArea: rect.width * rect.height,
    rect: {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    },
    isIframe: window.top !== window.self,
  };
}

function makeFrameId(timestamp: number): string {
  return `f_${Math.round(timestamp * 100)}_${Date.now().toString(36)}`;
}

function estimateBase64KB(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  const b64Len = commaIdx >= 0 ? dataUrl.length - commaIdx - 1 : dataUrl.length;
  return Math.max(1, Math.round((b64Len * 3) / 4 / 1024));
}

function captureFrameFromVideo(
  video: HTMLVideoElement,
  maxWidth = 640,
  quality = 0.78
): CaptureFrameResponse {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
    return {
      ok: false,
      reason: "not-ready",
      message: "Video frame is still buffering. Press play briefly and try again.",
    };
  }

  const scale = Math.min(1, maxWidth / video.videoWidth);
  const width = Math.max(1, Math.round(video.videoWidth * scale));
  const height = Math.max(1, Math.round(video.videoHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return {
      ok: false,
      reason: "error",
      message: "Could not initialize offscreen 2D canvas context.",
    };
  }

  try {
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    return {
      ok: true,
      frame: {
        id: makeFrameId(video.currentTime),
        timestamp: video.currentTime,
        width,
        height,
        dataUrl,
        method: "canvas",
        sizeKB: estimateBase64KB(dataUrl),
      },
    };
  } catch (err) {
    const isTainted =
      (err instanceof DOMException && err.name === "SecurityError") ||
      (err instanceof Error && /tainted|security/i.test(err.message));

    if (isTainted) {
      return {
        ok: false,
        reason: "tainted",
        message: "Canvas blocked by cross-origin CORS policy.",
      };
    }

    return {
      ok: false,
      reason: "error",
      message: err instanceof Error ? err.message : "Canvas frame export failed.",
    };
  }
}

async function waitForPaint(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => setTimeout(resolve, 90));
}

async function seekAndWait(
  video: HTMLVideoElement,
  targetTime: number,
  timeoutMs = 4000
): Promise<SeekWaitResponse> {
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    return { ok: false, message: "Video duration is not available yet." };
  }

  const clamped = Math.max(0, Math.min(targetTime, video.duration));

  if (Math.abs(video.currentTime - clamped) >= 0.05) {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        video.removeEventListener("seeked", finish);
        resolve();
      };
      const timer = window.setTimeout(finish, timeoutMs);
      video.addEventListener("seeked", finish, { once: true });
      video.currentTime = clamped;
    });
  }

  await waitForPaint();
  report();

  const rect = video.getBoundingClientRect();
  return {
    ok: true,
    currentTime: video.currentTime,
    rect: {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    },
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
  };
}

let hadVideo = false;
let boundVideo: HTMLVideoElement | null = null;

type SavedCaptureState = {
  video: HTMLVideoElement;
  currentTime: number;
  paused: boolean;
  muted: boolean;
  overlay: HTMLCanvasElement | null;
};

let savedCaptureState: SavedCaptureState | null = null;

function createFrozenOverlay(video: HTMLVideoElement): HTMLCanvasElement | null {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
    return null;
  }

  const rect = video.getBoundingClientRect();
  if (rect.width < 20 || rect.height < 20) return null;

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.width));
  canvas.height = Math.max(1, Math.round(rect.height));

  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  try {
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  } catch {
    return null;
  }

  Object.assign(canvas.style, {
    position: "fixed",
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    zIndex: "2147483646",
    pointerEvents: "none",
    backgroundColor: "#000000",
  });

  document.documentElement.appendChild(canvas);
  return canvas;
}

function removeFrozenOverlay(state: SavedCaptureState | null) {
  if (state?.overlay && state.overlay.isConnected) {
    state.overlay.remove();
  }
  if (state) {
    state.overlay = null;
  }
}

function prepareWindowCapture(video: HTMLVideoElement): WindowCaptureStateResponse {
  // Clean up any leftover overlay from a previous aborted run
  if (savedCaptureState) {
    removeFrozenOverlay(savedCaptureState);
    savedCaptureState = null;
  }

  const overlay = createFrozenOverlay(video);
  const snapshot: SavedCaptureState = {
    video,
    currentTime: video.currentTime,
    paused: video.paused,
    muted: video.muted,
    overlay,
  };
  savedCaptureState = snapshot;

  video.pause();
  video.muted = true;
  report();

  return {
    ok: true,
    currentTime: snapshot.currentTime,
    paused: snapshot.paused,
    muted: snapshot.muted,
  };
}

async function restoreWindowCapture(): Promise<{ ok: true }> {
  const snapshot = savedCaptureState;
  savedCaptureState = null;
  if (!snapshot) return { ok: true };

  const { video, currentTime, paused, muted } = snapshot;
  try {
    if (video.isConnected && Number.isFinite(video.duration) && video.duration > 0) {
      await seekAndWait(video, currentTime);
    }
    video.muted = muted;
    if (!paused && video.isConnected) {
      await video.play().catch(() => {});
    }
  } finally {
    removeFrozenOverlay(snapshot);
    report();
  }

  return { ok: true };
}

function report() {
  if (document.hidden) return;
  const video = getActiveVideo();

  if (!video) {
    if (hadVideo) {
      hadVideo = false;
      boundVideo = null;
      chrome.runtime
        .sendMessage({
          type: "VIDEO_STATE_REPORT",
          state: {
            found: false,
            title: document.title,
            url: window.location.href,
            currentTime: 0,
            duration: 0,
            paused: true,
            videoWidth: 0,
            videoHeight: 0,
            rectArea: 0,
            rect: { x: 0, y: 0, width: 0, height: 0 },
            isIframe: window.top !== window.self,
          } satisfies VideoState,
        })
        .catch(() => {});
    }
    return;
  }

  hadVideo = true;
  if (boundVideo !== video) {
    boundVideo = video;
    for (const evt of ["play", "pause", "seeked", "loadedmetadata"]) {
      video.addEventListener(evt, report);
    }
  }

  chrome.runtime
    .sendMessage({
      type: "VIDEO_STATE_REPORT",
      state: readState(video),
    })
    .catch(() => {});
}

window.setInterval(report, 500);
document.addEventListener("visibilitychange", report);
report();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const video = getActiveVideo();

  if (message?.type === "SEEK_VIDEO") {
    if (!video) return;
    const maxTime = Number.isFinite(video.duration) ? video.duration : 0;
    const nextTime = Math.max(0, Math.min(Number(message.time) || 0, maxTime));
    video.currentTime = nextTime;
    report();
    sendResponse({ ok: true, currentTime: video.currentTime });
    return;
  }

  if (message?.type === "SET_PAUSED") {
    if (!video) {
      sendResponse({ ok: false });
      return;
    }
    if (message.paused) {
      video.pause();
    } else {
      video.play().catch(() => {});
    }
    report();
    sendResponse({ ok: true, paused: video.paused });
    return;
  }

  if (message?.type === "CAPTURE_CURRENT_FRAME") {
    if (!video) {
      sendResponse({
        ok: false,
        reason: "no-video",
        message: "No active video element in this frame.",
      } satisfies CaptureFrameResponse);
      return;
    }
    sendResponse(
      captureFrameFromVideo(
        video,
        typeof message.maxWidth === "number" ? message.maxWidth : 640
      )
    );
    return;
  }

  if (message?.type === "PREPARE_WINDOW_CAPTURE") {
    if (!video) {
      sendResponse({
        ok: false,
        message: "No active video element in this frame.",
      } satisfies WindowCaptureStateResponse);
      return;
    }
    sendResponse(prepareWindowCapture(video));
    return;
  }

  if (message?.type === "RESTORE_WINDOW_CAPTURE") {
    restoreWindowCapture()
      .then((res) => sendResponse(res))
      .catch(() => {
        if (savedCaptureState) {
          removeFrozenOverlay(savedCaptureState);
          savedCaptureState = null;
        }
        sendResponse({ ok: false });
      });
    return true;
  }

  if (message?.type === "SET_CAPTURE_OVERLAY_VISIBLE") {
    if (savedCaptureState?.overlay) {
      savedCaptureState.overlay.style.opacity = message.visible ? "1" : "0";
    }
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "SEEK_AND_WAIT") {
    if (!video) {
      sendResponse({
        ok: false,
        message: "No active video element in this frame.",
      } satisfies SeekWaitResponse);
      return;
    }
    seekAndWait(video, Number(message.time) || 0)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          message: err instanceof Error ? err.message : "Seek failed.",
        } satisfies SeekWaitResponse)
      );
    return true;
  }
});