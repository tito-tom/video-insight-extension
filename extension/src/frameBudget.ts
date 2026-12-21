export type FramePreset = "min" | "rec" | "max";

// Set to 32 if you want faster iframe seeking & lower VLM token cost
export const MAX_FRAMES_HARD_CAP = 48;

export interface FrameBudget {
  durationSec: number;
  options: Record<FramePreset, number>;
  gapSec: (preset: FramePreset) => number;
}

const PRESET_FPS: Record<FramePreset, number> = {
  min: 0.25, // ~1 frame every 4s (overview)
  rec: 0.5,  // ~1 frame every 2s (general actions)
  max: 1.0,  // ~1 frame every 1s (quick micro-actions)
};

const PRESET_LIMITS: Record<FramePreset, { min: number; max: number }> = {
  min: { min: 4, max: 16 },
  rec: { min: 6, max: 32 },
  max: { min: 8, max: MAX_FRAMES_HARD_CAP },
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Computes Min / Rec / Max frame counts from selected window length.
 * Clamps each tier to stay practical for browser capture and VLM token budgets.
 */
export function getFrameBudget(startSec: number, endSec: number): FrameBudget {
  const durationSec = Math.max(0, endSec - startSec);

  const options: Record<FramePreset, number> = {
    min: clamp(durationSec * PRESET_FPS.min, PRESET_LIMITS.min.min, PRESET_LIMITS.min.max),
    rec: clamp(durationSec * PRESET_FPS.rec, PRESET_LIMITS.rec.min, PRESET_LIMITS.rec.max),
    max: clamp(durationSec * PRESET_FPS.max, PRESET_LIMITS.max.min, PRESET_LIMITS.max.max),
  };

  return {
    durationSec,
    options,
    gapSec: (preset: FramePreset) => {
      const count = options[preset];
      return count > 1 && durationSec > 0 ? durationSec / (count - 1) : 0;
    },
  };
}

/**
 * Parses "MM:SS" (e.g. "08:40", "60:00") or "HH:MM:SS" (e.g. "1:05:10") into seconds.
 * Returns null if the input is malformed.
 */
export function parseTimeToSeconds(raw: string): number | null {
  const clean = raw.trim();
  const match = clean.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;

  if (match[3] !== undefined) {
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }

  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (seconds >= 60) return null;
  return minutes * 60 + seconds;
}

/** Formats seconds as "MM:SS" (or "H:MM:SS" for >= 1 hour). */
export function formatSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;

  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}