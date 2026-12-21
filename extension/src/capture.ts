import { MAX_FRAMES_HARD_CAP } from "./frameBudget";
import type {
  CapturedFrame,
  CaptureFrameResponse,
  SeekWaitResponse,
  VideoRect,
  VideoState,
  WindowCaptureStateResponse,
} from "./types";

const MAX_WIDTH = 640;
const JPEG_QUALITY = 0.78;


function clampToViewport(rect: VideoRect): VideoRect | null {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(window.innerWidth, rect.x + rect.width);
  const bottom = Math.min(window.innerHeight, rect.y + rect.height);
  if (right - left < 40 || bottom - top < 40) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}


function getIframeViewportRect(video: VideoState): VideoRect | null {
  const iframes = Array.from(document.querySelectorAll("iframe"));
  let bestRect: DOMRect | null = null;
  let bestScore = -1;

  for (const iframe of iframes) {
    const r = iframe.getBoundingClientRect();
    if (r.width < 120 || r.height < 80) continue;
    if (
      r.bottom <= 0 ||
      r.right <= 0 ||
      r.top >= window.innerHeight ||
      r.left >= window.innerWidth
    ) {
      continue;
    }

    const src = (iframe.getAttribute("src") || "").toLowerCase();
    const area = r.width * r.height;
    const areaDiffRatio =
      Math.abs(area - video.rectArea) / Math.max(video.rectArea, 1);
    const isYoutube = src.includes("youtube") || src.includes("youtu.be");

    let score = 0;
    if (isYoutube) score += 100;
    if (areaDiffRatio < 0.25) score += 50;
    else if (areaDiffRatio < 0.6) score += 20;
    score -= areaDiffRatio * 10;

    if (score > bestScore) {
      bestScore = score;
      bestRect = r;
    }
  }

  if (!bestRect) return null;

  const rawLeft = bestRect.left + video.rect.x;
  const rawTop = bestRect.top + video.rect.y;
  const rawRight = rawLeft + video.rect.width;
  const rawBottom = rawTop + video.rect.height;

  const left = Math.max(0, bestRect.left, rawLeft);
  const top = Math.max(0, bestRect.top, rawTop);
  const right = Math.min(window.innerWidth, bestRect.right, rawRight);
  const bottom = Math.min(window.innerHeight, bestRect.bottom, rawBottom);

  if (right - left < 40 || bottom - top < 40) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}


function estimateBase64KB(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  const b64Len = commaIdx >= 0 ? dataUrl.length - commaIdx - 1 : dataUrl.length;
  return Math.max(1, Math.round((b64Len * 3) / 4 / 1024));
}


async function waitForRepaint(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
}


async function cropDataUrlToFrame(
  fullDataUrl: string,
  cropRect: VideoRect,
  timestamp: number
): Promise<CapturedFrame> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("Failed to decode screenshot image."));
    img.src = fullDataUrl;
  });

  const scaleX = img.naturalWidth / Math.max(window.innerWidth, 1);
  const scaleY = img.naturalHeight / Math.max(window.innerHeight, 1);

  const sx = Math.max(0, Math.round(cropRect.x * scaleX));
  const sy = Math.max(0, Math.round(cropRect.y * scaleY));
  const sw = Math.min(img.naturalWidth - sx, Math.round(cropRect.width * scaleX));
  const sh = Math.min(img.naturalHeight - sy, Math.round(cropRect.height * scaleY));

  if (sw < 20 || sh < 20) {
    throw new Error("Video is out of view. Scroll it into the viewport and retry.");
  }

  const outScale = Math.min(1, MAX_WIDTH / sw);
  const outW = Math.max(1, Math.round(sw * outScale));
  const outH = Math.max(1, Math.round(sh * outScale));

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not initialize crop canvas.");
  }

  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
  const dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);

  return {
    id: `c_${Math.round(timestamp * 100)}_${Date.now().toString(36)}`,
    timestamp,
    width: outW,
    height: outH,
    dataUrl,
    method: "tab-crop",
    sizeKB: estimateBase64KB(dataUrl),
  };
}


export function computeSampleTimestamps(
  startSec: number,
  endSec: number,
  maxFrames: number
): number[] {
  const s = Math.max(0, Math.min(startSec, endSec));
  const e = Math.max(0, Math.max(startSec, endSec));
  if (e - s < 0.25) return [Number(s.toFixed(2))];

  const count = Math.max(2, Math.min(MAX_FRAMES_HARD_CAP, Math.round(maxFrames)));
  const step = (e - s) / (count - 1);
  return Array.from({ length: count }, (_, idx) =>
    Number((s + step * idx).toFixed(2))
  );
}


export async function captureSingleFrame(
  video: VideoState,
  setHidden: (hidden: boolean) => void
): Promise<CapturedFrame> {
  // Tier 1: crisp direct <canvas> export inside the owning frame
  const directRes = (await chrome.runtime.sendMessage({
    type: "CAPTURE_CURRENT_FRAME",
    maxWidth: MAX_WIDTH,
  })) as CaptureFrameResponse;

  if (directRes?.ok) {
    return directRes.frame;
  }

  if (directRes?.reason === "not-ready" || directRes?.reason === "no-video") {
    throw new Error(directRes.message);
  }

  // Tier 2: fallback screenshot cropped to the player bounding box
  const cropRect = video.isIframe
    ? getIframeViewportRect(video)
    : clampToViewport(video.rect);

  if (!cropRect) {
    throw new Error("Scroll the video into view to use screenshot fallback.");
  }

  setHidden(true);
  await chrome.runtime
    .sendMessage({ type: "SET_CAPTURE_OVERLAY_VISIBLE", visible: false })
    .catch(() => {});
  try {
    await waitForRepaint();
    const tabRes = (await chrome.runtime.sendMessage({
      type: "CAPTURE_VISIBLE_TAB",
    })) as { ok: true; dataUrl: string } | { ok: false; message: string };

    if (!tabRes?.ok) {
      throw new Error(tabRes?.message || "Tab screenshot capture failed.");
    }

    return await cropDataUrlToFrame(tabRes.dataUrl, cropRect, video.currentTime);
  } finally {
    await chrome.runtime
      .sendMessage({ type: "SET_CAPTURE_OVERLAY_VISIBLE", visible: true })
      .catch(() => {});
    setHidden(false);
  }
}


export async function captureWindowFrames(options: {
  video: VideoState;
  startSec: number;
  endSec: number;
  maxFrames: number;
  setHidden: (hidden: boolean) => void;
  onProgress: (done: number, total: number, timestamp: number) => void;
}): Promise<CapturedFrame[]> {
  const { video, startSec, endSec, maxFrames, setHidden, onProgress } = options;

  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    throw new Error("Video duration isn't available yet.");
  }

  const timestamps = computeSampleTimestamps(startSec, endSec, maxFrames);
  const results: CapturedFrame[] = [];

  const prepRes = (await chrome.runtime.sendMessage({
    type: "PREPARE_WINDOW_CAPTURE",
  })) as WindowCaptureStateResponse;

  if (!prepRes?.ok) {
    throw new Error(prepRes?.message || "Could not prepare video for capture.");
  }

  try {
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      onProgress(i + 1, timestamps.length, ts);

      const seekRes = (await chrome.runtime.sendMessage({
        type: "SEEK_AND_WAIT",
        time: ts,
      })) as SeekWaitResponse;

      if (!seekRes?.ok) {
        throw new Error(seekRes?.message || `Could not seek to ${ts}s.`);
      }

      const stepVideo: VideoState = {
        ...video,
        currentTime: seekRes.currentTime,
        rect: seekRes.rect,
        videoWidth: seekRes.videoWidth,
        videoHeight: seekRes.videoHeight,
      };

      const frame = await captureSingleFrame(stepVideo, setHidden);
      results.push(frame);
    }
    return results;
  } finally {
    await chrome.runtime
      .sendMessage({ type: "RESTORE_WINDOW_CAPTURE" })
      .catch(() => {});
  }
}