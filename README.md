# Video Insight Assistant

A Chrome extension and stateless FastAPI backend that helps annotators quickly spot interesting, observable moments in long videos and turn them into concise, copyable `"Who ...?"` question ideas (built for WhoDunnit QA authoring, with support for YouTube and generic web videos).

---

## Features

- **In-page floating overlay (Shadow DOM):** Draggable pill and collapsible drawer with site-specific position persistence, live video sync, and Escape-to-close.
- **Dynamic time-window frame sampling:** Set Start/End timestamps and choose **Min** (`0.25 FPS`, 4–16 frames), **Rec** (`0.5 FPS`, 6–32 frames, default), or **Max** (`1 FPS`, 8–48 frames) with live gap estimation and amber warnings when the gap exceeds 3 seconds.
- **Non-disruptive capture:** Saves `currentTime`, `paused`, and `muted` state on the `<video>` element, pauses and mutes it behind a temporary frozen-frame canvas overlay during sequential seeking, then restores playback cleanly afterward (with screenshot-crop fallback when canvas export is blocked by CORS).
- **Collapsible frame viewer:** Captured frames stay hidden behind a **View (N) / Hide** toggle with a scrollable 2-column thumbnail grid, click-to-enlarge preview, and per-frame timestamp seek.
- **WhoDunnit context parser:** Automatically extracts day, camera, clock time, and formatted `Speaker: line` active transcript lines on WhoDunnit pages.
- **Switchable vision-language models:** Select between low-cost paid and free OpenRouter vision models directly from the **Model** dropdown (persisted via `chrome.storage.local`).
- **Actionable Question Ideas:** Returns short, pointable `"Who ...?"` ideas grounded in the sampled frames (never guessing participant names), with one-click **Copy**, **Copy all**, clickable `MM:SS–MM:SS` ranges, and frame seek pills (`F0`, `F1`, ...).
- **Stateless backend:** No database required—decodes frames in memory, skips static windows automatically, calls the selected OpenAI-compatible VLM endpoint with structured output (plus JSON fallback), validates frame IDs/bounds, and returns results directly.

---

## Architecture

```text
extension/ (Chrome MV3 · React 19 · TypeScript · Vite)
├── content-video.ts      # Runs in all frames: tracks <video>, seeks & exports frames
├── content-ui.tsx        # Runs in top frame: Shadow DOM drawer UI
├── capture.ts            # Sequential window sampling + canvas/tab-crop fallback
├── frameBudget.ts        # Min / Rec / Max frame count & gap calculation
├── whodunnit-context.ts  # Parses WhoDunnit metadata & speaker transcript lines
├── api.ts                # Thin client sending typed messages to service worker
└── background.ts         # Service worker proxy to http://127.0.0.1:8000

backend/ (FastAPI · OpenCV · OpenAI SDK · Docker)
├── app/main.py           # /health, /api/v1/models, /api/v1/windows/analyze
├── app/sampler.py        # Base64 decode, resize, JPEG encode, static-frame diff
├── app/vlm.py            # OpenAI-compatible VLM client + structured JSON fallback
├── app/validator.py      # Bounds, visibility, and frame-ID validation
├── app/schemas.py        # Pydantic request/response & VLM output schemas
└── app/config.py         # Environment-based settings (pydantic-settings)
```

Requests from the content script are routed through the background service worker (`background.ts`) to `http://127.0.0.1:8000` so HTTPS sites don't hit mixed-content or Private Network Access blocks.

---

## Quick Start

### 1. Backend (Docker)

Prerequisites: Docker (with Compose) and an OpenRouter or other OpenAI-compatible VLM API key.

```bash
cd backend
cp -n .env.example .env
# Edit .env and set OPENAI_API_KEY (and VLM_BASE_URL / VLM_MODEL if needed)
docker compose up --build -d
```

Verify it is running:

```bash
curl http://127.0.0.1:8000/health
# {"status":"ok"}
```

> **Note (Linux Docker permissions):** If you see `permission denied ... /var/run/docker.sock`, run `sudo usermod -aG docker $USER && newgrp docker` or prefix commands with `sudo`.

### 2. Local Python Environment (Optional, for IDE autocomplete)

Docker installs dependencies inside the container, so a local `.venv` is only needed for editor support or linting:

```bash
cd backend
uv sync --python 3.12
```

Select `backend/.venv/bin/python` as your editor's Python interpreter.

### 3. Chrome Extension

Prerequisites: Node.js 20+ and npm.

```bash
cd extension
npm install
npm run build
```

Load the extension in Chrome:

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select `extension/dist`
4. Open a video page (or refresh an already open tab) and click the **Video Insight** pill or toolbar icon

---

## Configuration (`backend/.env`)

| Variable | Default | Description |
|---|---|---|
| `OPENAI_API_KEY` | *(required)* | API key for OpenRouter or your OpenAI-compatible VLM provider |
| `VLM_BASE_URL` | `https://openrouter.ai/api/v1` | OpenAI-compatible base URL (OpenRouter, Google AI Studio, Ollama, etc.) |
| `VLM_MODEL` | `qwen/qwen4-35b-a3b` | Default cloud model ID preselected in the dropdown |
| `IMAGE_DETAIL` | `low` | Image detail hint sent to cloud APIs (set empty if a provider rejects it) |
| `OLLAMA_BASE_URL` | `http://host.docker.internal:11434/v1` | Local Ollama OpenAI-compatible endpoint |
| `OLLAMA_MODEL` | `qwen4:35b-a3b` | Local Ollama model shown in the dropdown as `Ollama · <model> (local)` |
| `OLLAMA_NUM_CTX` | `32768` | Context size hint for Ollama requests |
| `FRAME_MAX_WIDTH` | `640` | Maximum width in pixels when re-encoding frames |
| `JPEG_QUALITY` | `75` | JPEG compression quality (`1–100`) |
| `STATIC_DIFF_THRESHOLD` | `2.5` | Mean pixel-diff threshold below which a window is skipped as static |

### Switching providers

- **OpenRouter (default):** `VLM_BASE_URL=https://openrouter.ai/api/v1`
  - Built-in dropdown options include low-cost Qwen/Gemini/GPT vision models (`qwen/qwen4-35b-a3b`, `qwen/qwen3.7-flash`, `qwen/qwen3-vl-30b-a3b-instruct`, `google/gemini-2.5-flash-lite`, `openai/gpt-4o-mini`) and free tiers (`nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, `google/gemma-4-31b-it:free`, `google/gemma-4-26b-a4b-it:free`).
- **Google AI Studio (direct free tier):**
  ```env
  VLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
  VLM_MODEL=gemini-2.5-flash
  ```
- **Local Ollama on a GPU Lab PC (e.g. RTX 5090, 32 GB VRAM):**
  Both local Ollama and cloud API models appear in the same **Model** dropdown — no `.env` switching needed.
  1. Install Ollama and pull `qwen4:35b-a3b`:
     ```bash
     curl -fsSL https://ollama.com/install.sh | sh
     ollama pull qwen4:35b-a3b
     ```
  2. Expose Ollama to Docker and increase its context length (Linux systemd):
     ```bash
     sudo mkdir -p /etc/systemd/system/ollama.service.d
     printf "[Service]\nEnvironment=\"OLLAMA_HOST=0.0.0.0\"\nEnvironment=\"OLLAMA_CONTEXT_LENGTH=32768\"\n" | sudo tee /etc/systemd/system/ollama.service.d/override.conf
     sudo systemctl daemon-reload
     sudo systemctl restart ollama
     ```
  3. Set in `backend/.env` (already the defaults):
     ```env
     OLLAMA_BASE_URL=http://host.docker.internal:11434/v1
     OLLAMA_MODEL=qwen4:35b-a3b
     OLLAMA_NUM_CTX=32768
     ```
  4. Select **`Ollama · qwen4:35b-a3b (local)`** in the extension's **Model** dropdown.

---

## API Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Health check (`{"status": "ok"}`) |
| `GET` | `/api/v1/models` | Returns the configured default model and selectable model list |
| `POST` | `/api/v1/windows/analyze` | Accepts 1–48 base64 frames + optional `model` and `context_note`, skips static windows, runs VLM extraction, and returns validated question ideas |

Interactive OpenAPI docs are available at `http://127.0.0.1:8000/docs` while the backend is running.

---

## Usage Workflow

1. Open the drawer and confirm the header status pill is green (**API**).
2. Choose a **Mode** and **Model**.
3. Play/seek to the start of a segment and click **Start**, then seek to the end and click **End**.
4. Pick **Min**, **Rec**, or **Max** frame density and click **Capture Window**.
5. *(Optional)* Click **View (N)** to inspect captured thumbnails or jump to individual frames.
6. Click **Analyze Frames (N)** to generate concise `"Who ...?"` question ideas.
7. Click timestamps (`MM:SS–MM:SS`) or frame pills (`F0`, `F3`, ...) to verify the moment, then click **Copy** (or **Copy all**) and fill in the real participant names.

---

## Development Scripts

```bash
# Typecheck and build the Chrome extension
cd extension && npm run build

# Lint the extension
cd extension && npm run lint

# Rebuild/restart the backend container
cd backend && docker compose up --build -d
```

---

## Troubleshooting

- **Red `Offline` pill:** Ensure the backend container is running (`docker compose ps`) and reachable at `http://127.0.0.1:8000/health`.
- **Changes in extension not showing:** Rebuild with `npm run build`, click the reload icon on the extension in `chrome://extensions`, and refresh the target browser tab.
- **OpenRouter free model errors (`422` / `429` / `503`):** Free shared pools frequently throttle or fail upstream. Switch to a low-cost model in the **Model** dropdown (e.g., `Qwen 4 35B A3B` or `Qwen 3.7 Flash`), add a BYOK key in OpenRouter, or point `.env` to a direct Google AI Studio key.
