import type { WhoDunnitContext } from "./types";

const META_RE =
  /DAY\s*(\d+)\s*,\s*(\d{1,2}:\d{2}:\d{2})\s*[·•|\-–]\s*([^·•|\n–]+)/i;

const SKIP_TRANSCRIPT_LABELS = new Set([
  "TRANSCRIPT",
  "Original",
  "With Others",
  "All",
]);

const SILENT_LINE_RE =
  /^(\s*[-–—….]+\s*|\[\s*(silence|no speech|music|inaudible|ambient|blank_audio)\s*\]|\(\s*(silence|no speech|music|inaudible|ambient)\s*\)|no transcript.*|silent)$/i;

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function formatTranscriptLine(node: HTMLElement): string {
  const parts: string[] = [];

  for (const child of Array.from(node.childNodes)) {
    const raw = child.textContent ?? "";
    const cleaned = normalizeWhitespace(raw);
    if (cleaned) parts.push(cleaned);
  }

  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];

  const [first, ...rest] = parts;
  const remainder = rest.join(" ").trim();
  if (!remainder) return first;

  // If the leading node already ends with a colon or punctuation, just separate with a space.
  if (/[:\-–—]$/.test(first) || /[.!?]$/.test(first)) {
    return `${first} ${remainder}`;
  }

  // If the leading node is a short speaker label (e.g. "Tien" before "Probably here."),
  // separate speaker and spoken text with ": ".
  const firstChildIsElement =
    node.firstChild?.nodeType === Node.ELEMENT_NODE &&
    Array.from(node.childNodes).some(
      (n) => n !== node.firstChild && normalizeWhitespace(n.textContent ?? "").length > 0
    );

  if (firstChildIsElement && first.length <= 32 && /^[A-Za-z][\w\s.'-]*$/.test(first)) {
    return `${first}: ${remainder}`;
  }

  return parts.join(" ");
}

function isUsableTranscriptText(text: string): boolean {
  if (text.length < 3 || text.length > 240) return false;
  if (SKIP_TRANSCRIPT_LABELS.has(text)) return false;
  if (SILENT_LINE_RE.test(text)) return false;
  return true;
}


function readMetaLine(): {
    day: string | null;
    camera: string | null;
    clockTime: string | null;
    rawMetaLine: string | null;
}{
    const candidates = Array.from(
        document.querySelectorAll<HTMLElement>("div, p, span, figcaption")
    );

    for (const el of candidates) {
        if (el.children.length > 2) continue;
        const text = el.textContent?.replace(/\s+/g, " ").trim() ?? "";
        if (!text || text.length > 180) continue;

        const match = text.match(META_RE);
        if (match) {
        return {
            day: match[1].trim(),
            clockTime: match[2].trim(),
            camera: match[3].trim(),
            rawMetaLine: text,
        };
        }
    }

    // Fallback for Day dropdown if metadata line isn't matched
    let day: string | null = null;
    const selects = Array.from(document.querySelectorAll<HTMLSelectElement>("select"));
    for (const sel of selects) {
        const labelText =
        sel.previousElementSibling?.textContent ??
        sel.parentElement?.textContent ??
        "";
        if (/\bday\b/i.test(labelText) && sel.value) {
        day = sel.value.trim();
        break;
        }
    }

    return { day, camera: null, clockTime: null, rawMetaLine: null };
}


function readTranscript(): {
    transcriptLines: string[];
    activeTranscriptLine: string | null;
}{
    const headings = Array.from(
        document.querySelectorAll<HTMLElement>("div, span, h2, h3, h4, p")
    );

    let headerEl: HTMLElement | null = null;
    for (const el of headings) {
        if (el.children.length > 1) continue;

        const text = el.textContent?.replace(/\s+/g, " ").trim() ?? "";

        if (/^TRANSCRIPT\b/i.test(text) && text.length < 80) {
            headerEl = el;
            break;
        }
    }

    if (!headerEl) {
        return { transcriptLines: [], activeTranscriptLine: null };
    }

    let container: HTMLElement | null = headerEl.parentElement;

    for (let depth = 0; depth < 4 && container; depth++) {
        const lines = Array.from(
            container.querySelectorAll<HTMLElement>("div, li, p, button")
        ).filter((el) => {
            if (el.children.length > 3) return false;

            const t = formatTranscriptLine(el);
            
            return isUsableTranscriptText(t);
        });

        if (lines.length >= 3) {
        const seen = new Set<string>();
        const collected: { text: string; isBold: boolean }[] = [];

        for (const node of lines) {
            const text = formatTranscriptLine(node);
            if (!text || /^TRANSCRIPT\b/i.test(text) || !isUsableTranscriptText(text) || seen.has(text)) continue;
            seen.add(text);

            const weight = window.getComputedStyle(node).fontWeight;
            const numericWeight = Number.parseInt(weight, 10);
            const isBold =
            weight === "bold" ||
            (!Number.isNaN(numericWeight) && numericWeight >= 600);

            collected.push({ text, isBold });
        }

        const activeIdx = collected.findIndex((item) => item.isBold);
        const start = activeIdx >= 0 ? Math.max(0, activeIdx - 2) : 0;
        const slice = collected.slice(start, start + 6);

        return {
            transcriptLines: slice.map((item) => item.text),
            activeTranscriptLine:
            activeIdx >= 0 ? collected[activeIdx].text : null,
        };
        }

        container = container.parentElement;
    }

    return { transcriptLines: [], activeTranscriptLine: null };
}


export function readWhoDunnitContext(): WhoDunnitContext | null {
    if (!window.location.hostname.includes("whodunnit")){
        return null;
    }

    const meta = readMetaLine();
    const transcript = readTranscript();

    return {
        ...meta,
        ...transcript,
    };
}