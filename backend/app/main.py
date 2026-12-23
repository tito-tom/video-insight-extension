from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.sampler import compute_mean_frame_diff, decode_b64_frames
from app.schemas import (
    EventOut,
    ModelOption,
    ModelsListResponse,
    WindowAnalyzeRequest,
    WindowResultOut,
)
from app.validator import validate_candidate_event
from app.vlm import VLMConfigError, VLMOutputError, VLMRefusalError, analyze_window_frames

app = FastAPI(title="VideoInsight Studio Backend", version="0.2.0")

# chrome-extension:// IDs are auto-generated unless pinned via manifest key, so match by regex.
# Keep allow_credentials=False when using wildcard methods/headers.
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_origin_regex=r"^chrome-extension://.*$",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

DEFAULT_VLM_OPTIONS: list[tuple[str, str]] = [
    ("qwen/qwen4-35b-a3b", "Qwen 4 35B A3B ($0.02/M)"),
    ("qwen/qwen3.7-flash", "Qwen 3.7 Flash ($0.03/M)"),
    ("qwen/qwen3-vl-30b-a3b-instruct", "Qwen 3 VL 30B ($0.15/M)"),
    ("google/gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite ($0.10/M)"),
    ("openai/gpt-4o-mini", "GPT-4o mini ($0.15/M)"),
    ("nvidia/nemotron-3.5-super-vl:free", "Nemotron 3.5 Super VL (free)"),
    ("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "Nemotron 3 Nano Omni (free)"),
    ("google/gemma-4-31b-it:free", "Gemma 4 31B (free)"),
    ("google/gemma-4-26b-a4b-it:free", "Gemma 4 26B A4B (free)"),
]


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/v1/models", response_model=ModelsListResponse)
def list_models() -> ModelsListResponse:
    options: list[ModelOption] = []
    seen: set[str] = set()

    if settings.vlm_model and settings.vlm_model not in seen:
        known_label = dict(DEFAULT_VLM_OPTIONS).get(settings.vlm_model)
        options.append(
            ModelOption(id=settings.vlm_model, label=known_label or settings.vlm_model)
        )
        seen.add(settings.vlm_model)

    for model_id, label in DEFAULT_VLM_OPTIONS:
        if model_id not in seen:
            options.append(ModelOption(id=model_id, label=label))
            seen.add(model_id)

    ollama_id = f"ollama:{settings.ollama_model}"
    if settings.ollama_base_url and ollama_id not in seen:
        options.append(
            ModelOption(id=ollama_id, label=f"Ollama · {settings.ollama_model} (local)")
        )
        seen.add(ollama_id)

    return ModelsListResponse(default_model=settings.vlm_model, models=options)


@app.post("/api/v1/windows/analyze", response_model=WindowResultOut)
def analyze_browser_window(payload: WindowAnalyzeRequest) -> WindowResultOut:
    """Statelessly analyze pre-sampled base64 frames from the Chrome extension."""
    try:
        frames = decode_b64_frames(
            payload.frames, settings.frame_max_width, settings.jpeg_quality
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    start_sec = payload.window_start_sec
    end_sec = payload.window_end_sec
    mean_diff = compute_mean_frame_diff(frames)
    is_static = len(frames) >= 2 and mean_diff < settings.static_diff_threshold

    if is_static:
        return WindowResultOut(
            start_sec=start_sec,
            end_sec=end_sec,
            is_static=True,
            mean_frame_diff=round(mean_diff, 3),
            has_notable_activity=False,
            events=[],
        )

    valid_ids = {f.frame_id for f in frames}

    try:
        extraction, model_used = analyze_window_frames(
            start_sec,
            end_sec,
            frames,
            context_note=payload.context_note,
            model=payload.model,
        )
    except VLMRefusalError as exc:
        return WindowResultOut(
            start_sec=start_sec,
            end_sec=end_sec,
            is_static=False,
            mean_frame_diff=round(mean_diff, 3),
            has_notable_activity=False,
            raw_refusal=str(exc),
            events=[],
        )
    except VLMConfigError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except VLMOutputError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    events: list[EventOut] = []
    for idx, candidate in enumerate(extraction.candidate_events):
        status, reason = validate_candidate_event(
            event=candidate,
            has_notable_activity=extraction.has_notable_activity,
            valid_frame_ids=valid_ids,
            window_start_sec=start_sec,
            window_end_sec=end_sec,
        )
        events.append(
            EventOut(
                id=idx,
                event_label=candidate.event_label,
                visual_evidence=candidate.visual_evidence,
                start_sec=candidate.start_sec,
                end_sec=candidate.end_sec,
                evidence_frame_ids=candidate.evidence_frame_ids,
                visibility=candidate.visibility,
                self_confidence=candidate.self_confidence,
                status=status,
                filter_reason=reason,
            )
        )

    return WindowResultOut(
        start_sec=start_sec,
        end_sec=end_sec,
        is_static=False,
        mean_frame_diff=round(mean_diff, 3),
        has_notable_activity=extraction.has_notable_activity,
        vlm_model=model_used,
        events=events,
    )
