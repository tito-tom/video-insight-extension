import type {
  BackendApiResponse,
  BackendEvent,
  CaptureFrameResponse,
  ModelsListResponse,
  SeekWaitResponse,
  VideoState,
  WindowAnalyzePayload,
  WindowCaptureStateResponse,
  WindowResultOut,
} from "./types";

const BACKEND_BASE_URL = "http://127.0.0.1:8000";

async function extractErrorDetail(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: unknown };
    if (typeof body?.detail === "string") return body.detail;
    if (Array.isArray(body?.detail)) {
      return body.detail
        .map((item) =>
          typeof item === "object" && item && "msg" in item
            ? String((item as { msg: unknown }).msg)
            : JSON.stringify(item)
        )
        .join("; ");
    }
  } catch {
    // Non-JSON response body
  }
  return res.statusText || `HTTP ${res.status}`;
}

async function backendFetch<T>(
  path: string,
  init?: RequestInit
): Promise<BackendApiResponse<T>> {
  try {
    const res = await fetch(`${BACKEND_BASE_URL}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        message: await extractErrorDetail(res),
      };
    }
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch {
    return {
      ok: false,
      message: `Cannot reach backend at ${BACKEND_BASE_URL}. Is Docker running?`,
    };
  }
}

type FrameEntry = {
  frameId: number;
  state: VideoState;
  updatedAt: number;
};

const activeVideoFrames = new Map<number, FrameEntry>();
const MIN_CAPTURE_INTERVAL_MS = 600;
let lastCaptureAt = 0;

async function captureTabThrottled(windowId: number): Promise<string> {
  const elapsed = Date.now() - lastCaptureAt;
  if (elapsed < MIN_CAPTURE_INTERVAL_MS) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, MIN_CAPTURE_INTERVAL_MS - elapsed)
    );
  }
  lastCaptureAt = Date.now();
  return chrome.tabs.captureVisibleTab(windowId, {
    format: "jpeg",
    quality: 85,
  });
}

chrome.action.onClicked.addListener((tab) => {
  if (!tab.id || !tab.url || tab.url.startsWith("chrome://")) return;
  chrome.tabs
    .sendMessage(tab.id, { type: "TOGGLE_DRAWER" }, { frameId: 0 })
    .catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  activeVideoFrames.delete(tabId);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  const frameId = sender.frameId;

  if (
    message?.type === "VIDEO_STATE_REPORT" &&
    tabId !== undefined &&
    frameId !== undefined
  ) {
    const incoming = message.state as VideoState;
    const prev = activeVideoFrames.get(tabId);
    const now = Date.now();
    const isSameFrame = prev?.frameId === frameId;
    const prevIsStale = !prev || now - prev.updatedAt > 2000;

    if (!incoming.found) {
      if (isSameFrame) {
        activeVideoFrames.delete(tabId);
        chrome.tabs
          .sendMessage(tabId, { type: "VIDEO_STATE_PUSH", state: null }, { frameId: 0 })
          .catch(() => {});
      }
      return;
    }

    if (
      isSameFrame ||
      prevIsStale ||
      incoming.rectArea >= (prev?.state.rectArea ?? 0)
    ) {
      activeVideoFrames.set(tabId, { frameId, state: incoming, updatedAt: now });
      chrome.tabs
        .sendMessage(tabId, { type: "VIDEO_STATE_PUSH", state: incoming }, { frameId: 0 })
        .catch(() => {});
    }
    return;
  }

  if (message?.type === "GET_ACTIVE_VIDEO" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    const isFresh = entry && Date.now() - entry.updatedAt < 4000;
    sendResponse(isFresh ? entry.state : null);
    return;
  }

  if (message?.type === "SEEK_ACTIVE_VIDEO" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (entry) {
      chrome.tabs
        .sendMessage(
          tabId,
          { type: "SEEK_VIDEO", time: message.time },
          { frameId: entry.frameId }
        )
        .catch(() => {});
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false });
    }
    return;
  }

  if (message?.type === "SET_ACTIVE_PAUSED" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (!entry) {
      sendResponse({ ok: false });
      return;
    }
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "SET_PAUSED", paused: Boolean(message.paused) },
        { frameId: entry.frameId }
      )
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "CAPTURE_CURRENT_FRAME" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (!entry) {
      sendResponse({
        ok: false,
        reason: "no-video",
        message: "No active video detected on this tab.",
      } satisfies CaptureFrameResponse);
      return;
    }
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "CAPTURE_CURRENT_FRAME", maxWidth: message.maxWidth ?? 640 },
        { frameId: entry.frameId }
      )
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          reason: "error",
          message: err instanceof Error ? err.message : "Frame capture message failed.",
        } satisfies CaptureFrameResponse)
      );
    return true;
  }

  if (message?.type === "SEEK_AND_WAIT" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (!entry) {
      sendResponse({
        ok: false,
        message: "No active video detected on this tab.",
      } satisfies SeekWaitResponse);
      return;
    }
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "SEEK_AND_WAIT", time: message.time },
        { frameId: entry.frameId }
      )
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          message: err instanceof Error ? err.message : "Seek request failed.",
        } satisfies SeekWaitResponse)
      );
    return true;
  }

  if (message?.type === "PREPARE_WINDOW_CAPTURE" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (!entry) {
      sendResponse({
        ok: false,
        message: "No active video detected on this tab.",
      } satisfies WindowCaptureStateResponse);
      return;
    }
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "PREPARE_WINDOW_CAPTURE" },
        { frameId: entry.frameId }
      )
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          message: err instanceof Error ? err.message : "Prepare capture failed.",
        } satisfies WindowCaptureStateResponse)
      );
    return true;
  }

  if (message?.type === "RESTORE_WINDOW_CAPTURE" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (!entry) {
      sendResponse({ ok: false, message: "No active video detected on this tab." });
      return;
    }
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "RESTORE_WINDOW_CAPTURE" },
        { frameId: entry.frameId }
      )
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          message: err instanceof Error ? err.message : "Restore capture failed.",
        })
      );
    return true;
  }

  if (message?.type === "SET_CAPTURE_OVERLAY_VISIBLE" && tabId !== undefined) {
    const entry = activeVideoFrames.get(tabId);
    if (!entry) {
      sendResponse({ ok: false });
      return;
    }
    chrome.tabs
      .sendMessage(
        tabId,
        { type: "SET_CAPTURE_OVERLAY_VISIBLE", visible: Boolean(message.visible) },
        { frameId: entry.frameId }
      )
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "BACKEND_HEALTH") {
    backendFetch<{ status: string }>("/health", { method: "GET" }).then(
      sendResponse
    );
    return true;
  }

  if (message?.type === "BACKEND_LIST_MODELS") {
    backendFetch<ModelsListResponse>("/api/v1/models", { method: "GET" }).then(
      sendResponse
    );
    return true;
  }

  if (message?.type === "BACKEND_ANALYZE_WINDOW") {
    const payload = message.payload as WindowAnalyzePayload;
    backendFetch<WindowResultOut>("/api/v1/windows/analyze", {
      method: "POST",
      body: JSON.stringify(payload),
    }).then(sendResponse);
    return true;
  }

  if (message?.type === "BACKEND_REVIEW_EVENT") {
    const eventId = Number(message.eventId);
    const status = String(message.status);
    const reviewerNote =
      typeof message.reviewerNote === "string"
        ? message.reviewerNote
        : undefined;
    backendFetch<BackendEvent>(`/api/v1/events/${eventId}`, {
      method: "PATCH",
      body: JSON.stringify({ status, reviewer_note: reviewerNote }),
    }).then(sendResponse);
    return true;
  }

  if (
    message?.type === "CAPTURE_VISIBLE_TAB" &&
    tabId !== undefined &&
    sender.tab?.windowId !== undefined
  ) {
    captureTabThrottled(sender.tab.windowId)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((err) =>
        sendResponse({
          ok: false,
          message: err instanceof Error ? err.message : "Tab screenshot failed.",
        })
      );
    return true;
  }
});