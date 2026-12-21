import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { createRoot } from "react-dom/client";
import { captureSingleFrame, captureWindowFrames } from "./capture";
import drawerStyles from "./drawer.css?inline";
import { getFrameBudget, type FramePreset } from "./frameBudget";

import type {
  CapturedFrame,
  Mode,
  VideoState,
  WhoDunnitContext,
} from "./types";

import { readWhoDunnitContext } from "./whodunnit-context";
 
const HOST_ID = "video-insight-assistant-host";
const POS_STORAGE_KEY = `video-insight-pos:${window.location.hostname}`;
const MARGIN = 8;
const DRAG_THRESHOLD_PX = 4;

type Position = { x: number; y: number };

type DragState = {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
  moved: boolean;
  fromPill: boolean;
};

function clampPosition(x: number, y: number, el: HTMLElement | null): Position {
  const rect = el?.getBoundingClientRect();
  const width = rect?.width ?? 200;
  const height = rect?.height ?? 40;
  const maxX = Math.max(MARGIN, window.innerWidth - width - MARGIN);
  const maxY = Math.max(MARGIN, window.innerHeight - height - MARGIN);
  return {
    x: Math.min(Math.max(MARGIN, Math.round(x)), maxX),
    y: Math.min(Math.max(MARGIN, Math.round(y)), maxY),
  };
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function cleanTitle(raw: string): string {
  return raw.replace(/^\(\d+\)\s*/, "").replace(/\s*-\s*YouTube$/, "");
}

function defaultMode(): Mode {
  const host = window.location.hostname;
  if (host.includes("whodunnit")) return "whodunnit";
  if (host.includes("youtube.com")) return "learn";
  return "generic";
}

function DrawerApp() {
  const isWhoDunnit = window.location.hostname.includes("whodunnit");
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>(defaultMode);
  const [video, setVideo] = useState<VideoState | null>(null);
  const [pos, setPos] = useState<Position | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hiddenForCapture, setHiddenForCapture] = useState(false);

  const [startSec, setStartSec] = useState<number | null>(null);
  const [endSec, setEndSec] = useState<number | null>(null);
  const [framePreset, setFramePreset] = useState<FramePreset>("rec");
  const [frames, setFrames] = useState<CapturedFrame[]>([]);
  const [showCaptured, setShowCaptured] = useState(false);
  const [selectedFrameId, setSelectedFrameId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [context, setContext] = useState<WhoDunnitContext | null>(null);

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const posRef = useRef<Position | null>(null);
  const suppressClickRef = useRef(false);

  const refreshContext = useCallback(() => {
    setContext(readWhoDunnitContext());
  }, []);

  // Restore saved position for this site
  useEffect(() => {
    chrome.storage?.local
      ?.get(POS_STORAGE_KEY)
      .then((result) => {
        const saved = result?.[POS_STORAGE_KEY] as Position | undefined;
        if (
          saved &&
          typeof saved.x === "number" &&
          typeof saved.y === "number" &&
          Number.isFinite(saved.x) &&
          Number.isFinite(saved.y)
        ) {
          posRef.current = saved;
          setPos(saved);
        }
      })
      .catch(() => {});
  }, []);

  // Sync live video state + keyboard Escape
  useEffect(() => {
    chrome.runtime
      .sendMessage({ type: "GET_ACTIVE_VIDEO" })
      .then((res) => {
        if (res) setVideo(res as VideoState);
      })
      .catch(() => {});

    const onMessage = (message: { type?: string; state?: VideoState | null }) => {
      if (message?.type === "TOGGLE_DRAWER") {
        setOpen((prev) => !prev);
      }
      if (message?.type === "VIDEO_STATE_PUSH") {
        setVideo(message.state ?? null);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedFrameId(null);
        setOpen(false);
      }
    };

    chrome.runtime.onMessage.addListener(onMessage);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      chrome.runtime.onMessage.removeListener(onMessage);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Refresh WhoDunnit context when drawer opens in WhoDunnit mode
  useEffect(() => {
    if (open && isWhoDunnit) {
      refreshContext();
    }
  }, [open, isWhoDunnit, refreshContext]);

  // Keep widget inside viewport when content height changes
  useLayoutEffect(() => {
    if (!pos || hiddenForCapture) return;
    const clamped = clampPosition(pos.x, pos.y, anchorRef.current);
    if (clamped.x !== pos.x || clamped.y !== pos.y) {
      posRef.current = clamped;
      setPos(clamped);
    }
  }, [open, pos, frames.length, showCaptured, selectedFrameId, hiddenForCapture]);

  // Keep widget inside viewport on window resize
  useEffect(() => {
    const onResize = () => {
      setPos((prev) => {
        if (!prev) return prev;
        const clamped = clampPosition(prev.x, prev.y, anchorRef.current);
        posRef.current = clamped;
        return clamped.x !== prev.x || clamped.y !== prev.y ? clamped : prev;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const startDrag = (e: ReactPointerEvent<HTMLElement>, fromPill: boolean) => {
    if (e.button !== 0) return;
    if (!fromPill && (e.target as Element).closest("button")) return;

    const anchor = anchorRef.current;
    if (!anchor) return;
    if (fromPill) suppressClickRef.current = false;

    const rect = anchor.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);

    dragRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
      fromPill,
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;

    if (!drag.moved) {
      drag.moved = true;
      setDragging(true);
    }

    const next = clampPosition(
      drag.originX + dx,
      drag.originY + dy,
      anchorRef.current
    );
    posRef.current = next;
    setPos(next);
  };

  const endDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    dragRef.current = null;
    setDragging(false);

    if (drag.moved) {
      if (drag.fromPill) suppressClickRef.current = true;
      const latest = posRef.current;
      if (latest) {
        chrome.storage?.local
          ?.set({ [POS_STORAGE_KEY]: latest })
          .catch(() => {});
      }
    }
  };

  const handlePillClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setOpen((prev) => !prev);
  };

  const resetPosition = () => {
    posRef.current = null;
    setPos(null);
    chrome.storage?.local?.remove(POS_STORAGE_KEY).catch(() => {});
  };

  const seekTo = (time: number) => {
    chrome.runtime
      .sendMessage({ type: "SEEK_ACTIVE_VIDEO", time })
      .catch(() => {});
  };

  const seekBy = (delta: number) => {
    if (!video?.found) return;
    seekTo(video.currentTime + delta);
  };

  const handleCaptureSingle = async () => {
    if (!video?.found || busy) return;
    setBusy(true);
    setErrorMsg("");
    setStatusMsg("Capturing current frame...");

    try {
      if (isWhoDunnit) refreshContext();
      const frame = await captureSingleFrame(video, setHiddenForCapture);
      setFrames((prev) =>
        [...prev, frame].sort((a, b) => a.timestamp - b.timestamp)
      );
      setStatusMsg(
        `Captured ${formatTime(frame.timestamp)} via ${
          frame.method === "canvas" ? "canvas" : "screenshot crop"
        } (${frame.sizeKB} KB).`
      );
    } catch (err) {
      setStatusMsg("");
      setErrorMsg(err instanceof Error ? err.message : "Frame capture failed.");
    } finally {
      setBusy(false);
    }
  };

  const hasWindowBounds = startSec !== null && endSec !== null;
  const frameBudget = getFrameBudget(startSec ?? 0, endSec ?? 0);
  const windowDurationSec = hasWindowBounds ? frameBudget.durationSec : 0;
  const selectedFrameCount = frameBudget.options[framePreset];
  const selectedGapSec = frameBudget.gapSec(framePreset);
  const formattedGap = selectedGapSec.toFixed(1).replace(/\.0$/, "");
  const formattedDuration = Math.round(windowDurationSec);

  const handleCaptureWindow = async () => {
    if (!video?.found || busy || startSec === null || endSec === null) return;
    if (windowDurationSec <= 0) {
      setErrorMsg("End must be after Start.");
      return;
    }

    setBusy(true);
    setErrorMsg("");
    setStatusMsg("Preparing window capture...");

    try {
      if (isWhoDunnit) refreshContext();
      const captured = await captureWindowFrames({
        video,
        startSec,
        endSec,
        maxFrames: selectedFrameCount,
        setHidden: setHiddenForCapture,
        onProgress: (done, total, ts) => {
          setStatusMsg(`Sampling frame ${done}/${total} (${formatTime(ts)})...`);
        },
      });
      setFrames(captured);
      setSelectedFrameId(null);
      const totalKB = captured.reduce((acc, f) => acc + f.sizeKB, 0);
      const methodLabel = captured.every((f) => f.method === "canvas")
        ? "canvas"
        : captured.every((f) => f.method === "tab-crop")
          ? "screenshot crop"
          : "mixed";
      setStatusMsg(
        `Captured ${captured.length} frames via ${methodLabel} (${totalKB} KB total).`
      );
    } catch (err) {
      setStatusMsg("");
      setErrorMsg(
        err instanceof Error ? err.message : "Window capture failed."
      );
    } finally {
      setBusy(false);
    }
  };

  const removeFrame = (id: string) => {
    setFrames((prev) => prev.filter((f) => f.id !== id));
    if (selectedFrameId === id) setSelectedFrameId(null);
  };

  const clearFrames = () => {
    setFrames([]);
    setShowCaptured(false);
    setSelectedFrameId(null);
    setStatusMsg("");
    setErrorMsg("");
  };

  const totalKB = frames.reduce((sum, f) => sum + f.sizeKB, 0);
  const selectedFrame = frames.find((f) => f.id === selectedFrameId) ?? null;

  const pillLabel = video?.found
    ? `Video Insight · ${formatTime(video.currentTime)}`
    : "Video Insight";

  const canCaptureWindow =
    Boolean(video?.found) && !busy && windowDurationSec > 0;

  const panelCard = open && (
    <section className="panel">
      <div
        className="header"
        title="Drag to move"
        onPointerDown={(e) => startDrag(e, false)}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <span className="title-wrap">
          <span className="grip" aria-hidden="true">
            ⋮⋮
          </span>
          <span className="title">Video Insight</span>
        </span>
        <span className="header-actions">
          {pos && (
            <button
              className="icon-btn"
              title="Reset position"
              onClick={resetPosition}
            >
              ↺
            </button>
          )}
          <button
            className="icon-btn"
            title="Collapse (Esc)"
            onClick={() => setOpen(false)}
          >
            {isWhoDunnit ? "▴" : "▾"}
          </button>
        </span>
      </div>

      <label className="label">Mode</label>
      <select
        className="select"
        value={mode}
        onChange={(e) => setMode(e.target.value as Mode)}
      >
        <option value="whodunnit">WhoDunnit Assist</option>
        <option value="learn">Learn Mode (YouTube)</option>
        <option value="generic">Generic Video</option>
      </select>

      {errorMsg && <div className="error-bar">{errorMsg}</div>}
      {statusMsg && !errorMsg && <div className="status-bar">{statusMsg}</div>}

      {video?.found ? (
        <>
          <div className="card">
            <div className="video-title">
              {cleanTitle(video.title) || "Embedded Video"}
            </div>
            <div className="meta">
              Time: <strong>{formatTime(video.currentTime)}</strong> /{" "}
              {formatTime(video.duration)} ({video.paused ? "Paused" : "Playing"})
            </div>
            <div className="submeta">
              {video.videoWidth}×{video.videoHeight} ·{" "}
              {video.isIframe ? "Embedded iframe" : "Direct video"}
            </div>
            <div className="controls">
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => seekBy(-5)}
              >
                -5s
              </button>
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => seekBy(5)}
              >
                +5s
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={busy}
                onClick={handleCaptureSingle}
              >
                Capture Frame
              </button>
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <span className="section-title">Time Window</span>
              <span className="vi-cap-pill">
                {windowDurationSec > 0 ? `${selectedFrameCount} frames` : "—"}
              </span>
            </div>

            <div className="range-grid">
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => setStartSec(video.currentTime)}
              >
                Start: {startSec !== null ? formatTime(startSec) : "Set"}
              </button>
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => setEndSec(video.currentTime)}
              >
                End: {endSec !== null ? formatTime(endSec) : "Set"}
              </button>
            </div>

            <div className="vi-frame-presets" role="group" aria-label="Frame density">
              {(["min", "rec", "max"] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`vi-frame-preset-btn${framePreset === preset ? " active" : ""}`}
                  disabled={busy}
                  onClick={() => setFramePreset(preset)}
                >
                  <span>{preset === "min" ? "Min" : preset === "rec" ? "Rec" : "Max"}</span>
                  <span className="vi-frame-preset-sub">
                    {frameBudget.options[preset]} frames
                  </span>
                </button>
              ))}
            </div>

            <div
              className={`vi-frame-gap${
                windowDurationSec > 0 && selectedGapSec > 3 ? " warning" : ""
              }`}
            >
              {windowDurationSec > 0
                ? `~${formattedGap}s gap (${formattedDuration}s clip)`
                : hasWindowBounds
                  ? "End must be after Start."
                  : "Set Start and End times."}
            </div>

            <button
              className="btn btn-primary"
              style={{ width: "100%" }}
              disabled={!canCaptureWindow}
              onClick={handleCaptureWindow}
            >
              {busy ? "Sampling..." : "Capture Window"}
            </button>
          </div>
        </>
      ) : (
        <div className="card">
          <p className="empty">No active video detected on this tab yet.</p>
        </div>
      )}

      {isWhoDunnit && mode === "whodunnit" && (
        <div className="card">
          <div className="card-head">
            <span className="section-title">WhoDunnit Context</span>
            <button
              className="btn-ghost"
              title="Refresh context"
              onClick={refreshContext}
            >
              ↻ Refresh
            </button>
          </div>
          {context?.day || context?.camera || context?.clockTime ? (
            <div className="context-line">
              {context.day && <strong>Day {context.day}</strong>}
              {context.camera && <> · {context.camera}</>}
              {context.clockTime && <> · {context.clockTime}</>}
            </div>
          ) : (
            <div className="context-line" style={{ color: "#a1a1aa" }}>
              Day/camera metadata line not detected yet.
            </div>
          )}
          {context?.activeTranscriptLine ? (
            <div className="context-quote">{context.activeTranscriptLine}</div>
          ) : context?.transcriptLines.length ? (
            <div className="context-quote">{context.transcriptLines[0]}</div>
          ) : null}
        </div>
      )}

      {frames.length > 0 && (
        <div className="card">
          <div className="card-head">
            <span className="section-title">
              Captured ({frames.length} · {totalKB} KB)
            </span>
            <div className="vi-captured-actions">
              <button
                type="button"
                className="vi-captured-toggle"
                onClick={() => setShowCaptured((prev) => !prev)}
              >
                {showCaptured ? "Hide" : `View (${frames.length})`}
              </button>
              <button className="btn-ghost" onClick={clearFrames}>
                Clear
              </button>
            </div>
          </div>

          {showCaptured && (
            <>
              {selectedFrame && (
                <div className="preview-box">
                  <img
                    src={selectedFrame.dataUrl}
                    alt={`Frame at ${formatTime(selectedFrame.timestamp)}`}
                    className="preview-img"
                    title="Click to close preview"
                    style={{ cursor: "pointer" }}
                    onClick={() => setSelectedFrameId(null)}
                  />
                </div>
              )}

              <div className="vi-captured-grid">
                {frames.map((frame) => (
                  <div className="thumb-card" key={frame.id}>
                    <button
                      className="remove-btn"
                      title="Remove frame"
                      onClick={() => removeFrame(frame.id)}
                    >
                      ×
                    </button>
                    <img
                      src={frame.dataUrl}
                      alt={`Captured frame ${formatTime(frame.timestamp)}`}
                      className="thumb-img"
                      title="Click to enlarge"
                      onClick={() =>
                        setSelectedFrameId((prev) =>
                          prev === frame.id ? null : frame.id
                        )
                      }
                    />
                    <div className="thumb-footer">
                      <button
                        className="ts-link"
                        title="Jump video to this timestamp"
                        onClick={() => seekTo(frame.timestamp)}
                      >
                        {formatTime(frame.timestamp)}
                      </button>
                      <span>
                        {frame.sizeKB}KB
                        <span className="method-pill">
                          {frame.method === "canvas" ? "canvas" : "crop"}
                        </span>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );

  const toggleButton = (
    <button
      className="pill"
      title="Click to toggle · Drag to move"
      onClick={handlePillClick}
      onPointerDown={(e) => startDrag(e, true)}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <span className={`dot ${video?.found ? "live" : ""}`} />
      <span>{pillLabel}</span>
      <span>{open ? (isWhoDunnit ? "▴" : "▾") : isWhoDunnit ? "▾" : "▴"}</span>
    </button>
  );

  const anchorClass = [
    "anchor",
    pos ? "custom" : isWhoDunnit ? "top-center" : "bottom-right",
    dragging ? "dragging" : "",
    hiddenForCapture ? "capture-hidden" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={anchorRef}
      className={anchorClass}
      style={pos ? { left: `${pos.x}px`, top: `${pos.y}px` } : undefined}
    >
      {isWhoDunnit ? (
        <>
          {toggleButton}
          {panelCard}
        </>
      ) : (
        <>
          {panelCard}
          {toggleButton}
        </>
      )}
    </div>
  );
}

if (window.top === window.self && !document.getElementById(HOST_ID)) {
  const host = document.createElement("div");
  host.id = HOST_ID;
  document.documentElement.appendChild(host);

  const shadowRoot = host.attachShadow({ mode: "open" });
  const styleEl = document.createElement("style");
  styleEl.textContent = drawerStyles;
  shadowRoot.appendChild(styleEl);

  const mountEl = document.createElement("div");
  shadowRoot.appendChild(mountEl);

  createRoot(mountEl).render(<DrawerApp />);
}