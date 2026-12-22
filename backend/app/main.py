from contextlib import asynccontextmanager
from pathlib import Path
import shutil
import tempfile

from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.database import engine, get_db
from app.models import AnalysisWindow, Base, CandidateEventRecord, Video
from app.sampler import (
    SampledFrame,
    compute_mean_frame_diff,
    decode_b64_frames,
    extract_windows_from_video,
)
from app.schemas import (
    EventOut,
    EventStatus,
    ModelOption,
    ModelsListResponse,
    ReviewUpdateRequest,
    VideoAnalyzeResponse,
    VideoOut,
    WindowAnalyzeRequest,
    WindowResultOut,
)
from app.validator import apply_overlap_consensus, validate_candidate_event
from app.vlm import VLMConfigError, VLMOutputError, VLMRefusalError, analyze_window_frames


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(bind=engine)
    yield


app = FastAPI(title="VideoInsight Studio Backend", version="0.1.0", lifespan=lifespan)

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


def _process_and_persist_window(
    db: Session,
    video: Video,
    window_index: int,
    start_sec: float,
    end_sec: float,
    frames: list[SampledFrame],
    context_note: str | None = None,
    model: str | None = None,
) -> WindowResultOut:
    mean_diff = compute_mean_frame_diff(frames)
    is_static = len(frames) >= 2 and mean_diff < settings.static_diff_threshold
    valid_ids = {f.frame_id for f in frames}

    window_row = AnalysisWindow(
        video_id=video.id,
        window_index=window_index,
        start_sec=start_sec,
        end_sec=end_sec,
        is_static=is_static,
        mean_frame_diff=round(mean_diff, 3),
        has_notable_activity=False,
        frame_ids_json=sorted(valid_ids),
    )
    db.add(window_row)
    db.flush()

    event_rows: list[CandidateEventRecord] = []

    if not is_static:
        try:
            extraction, model_used = analyze_window_frames(
                start_sec, end_sec, frames, context_note=context_note, model=model
            )
            window_row.vlm_model = model_used
            window_row.has_notable_activity = extraction.has_notable_activity

            for candidate in extraction.candidate_events:
                status, reason = validate_candidate_event(
                    event=candidate,
                    has_notable_activity=extraction.has_notable_activity,
                    valid_frame_ids=valid_ids,
                    window_start_sec=start_sec,
                    window_end_sec=end_sec,
                )
                row = CandidateEventRecord(
                    video_id=video.id,
                    window_id=window_row.id,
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
                db.add(row)
                event_rows.append(row)

            db.flush()
            apply_overlap_consensus(db, video.id, window_row, event_rows)

        except VLMRefusalError as exc:
            window_row.raw_refusal = str(exc)

    db.commit()
    db.refresh(window_row)
    for row in event_rows:
        db.refresh(row)

    return WindowResultOut(
        window_id=window_row.id,
        video_id=video.id,
        window_index=window_row.window_index,
        start_sec=window_row.start_sec,
        end_sec=window_row.end_sec,
        is_static=window_row.is_static,
        mean_frame_diff=window_row.mean_frame_diff,
        has_notable_activity=window_row.has_notable_activity,
        vlm_model=window_row.vlm_model,
        raw_refusal=window_row.raw_refusal,
        events=[EventOut.model_validate(row) for row in event_rows],
    )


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

    return ModelsListResponse(default_model=settings.vlm_model, models=options)


@app.post("/api/v1/windows/analyze", response_model=WindowResultOut)
def analyze_browser_window(
    payload: WindowAnalyzeRequest,
    db: Session = Depends(get_db),
) -> WindowResultOut:
    """Accept pre-sampled base64 frames directly from the Chrome extension."""
    try:
        frames = decode_b64_frames(
            payload.frames, settings.frame_max_width, settings.jpeg_quality
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    video = db.get(Video, payload.video_id) if payload.video_id else None
    if video is None:
        video = Video(
            title=payload.title,
            source_type="browser",
            source_url=payload.source_url,
        )
        db.add(video)
        db.flush()

    try:
        return _process_and_persist_window(
            db=db,
            video=video,
            window_index=payload.window_index,
            start_sec=payload.window_start_sec,
            end_sec=payload.window_end_sec,
            frames=frames,
            context_note=payload.context_note,
            model=payload.model,
        )
    except VLMConfigError as exc:
        db.rollback()
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except VLMOutputError as exc:
        db.rollback()
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/v1/videos/analyze", response_model=VideoAnalyzeResponse)
def analyze_uploaded_video(
    file: UploadFile = File(...),
    title: str | None = Form(default=None),
    db: Session = Depends(get_db),
) -> VideoAnalyzeResponse:
    """Upload a video clip, slice into 20s/15s windows on CPU, gate static chunks, and analyze."""
    suffix = Path(file.filename or "video.mp4").suffix or ".mp4"
    tmp_path: Path | None = None

    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            shutil.copyfileobj(file.file, tmp)
            tmp_path = Path(tmp.name)

        duration_sec, sampled_windows = extract_windows_from_video(
            video_path=tmp_path,
            window_sec=settings.window_sec,
            stride_sec=settings.stride_sec,
            frames_per_window=settings.frames_per_window,
            max_width=settings.frame_max_width,
            jpeg_quality=settings.jpeg_quality,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        if tmp_path and tmp_path.exists():
            tmp_path.unlink()

    video = Video(
        title=title or (file.filename or "Uploaded video"),
        source_type="upload",
        duration_sec=duration_sec,
    )
    db.add(video)
    db.commit()
    db.refresh(video)

    results: list[WindowResultOut] = []
    skipped_static = 0

    try:
        for window_idx, start_sec, end_sec, frames in sampled_windows:
            out = _process_and_persist_window(
                db=db,
                video=video,
                window_index=window_idx,
                start_sec=start_sec,
                end_sec=end_sec,
                frames=frames,
            )
            if out.is_static:
                skipped_static += 1
            results.append(out)
    except VLMConfigError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except VLMOutputError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return VideoAnalyzeResponse(
        video_id=video.id,
        title=video.title,
        duration_sec=duration_sec,
        windows_processed=len(results),
        windows_skipped_static=skipped_static,
        windows=results,
    )


@app.get("/api/v1/videos", response_model=list[VideoOut])
def list_videos(db: Session = Depends(get_db)) -> list[VideoOut]:
    rows = db.scalars(select(Video).order_by(Video.created_at.desc())).all()
    return [VideoOut.model_validate(row) for row in rows]


@app.get("/api/v1/videos/{video_id}/events", response_model=list[EventOut])
def list_video_events(
    video_id: str,
    status: EventStatus | None = Query(default=None),
    db: Session = Depends(get_db),
) -> list[EventOut]:
    if db.get(Video, video_id) is None:
        raise HTTPException(status_code=404, detail="Video not found")

    stmt = select(CandidateEventRecord).where(CandidateEventRecord.video_id == video_id)
    if status is not None:
        stmt = stmt.where(CandidateEventRecord.status == status)
    stmt = stmt.order_by(CandidateEventRecord.start_sec.asc(), CandidateEventRecord.id.asc())

    rows = db.scalars(stmt).all()
    return [EventOut.model_validate(row) for row in rows]


@app.patch("/api/v1/events/{event_id}", response_model=EventOut)
def review_event(
    event_id: int,
    payload: ReviewUpdateRequest,
    db: Session = Depends(get_db),
) -> EventOut:
    row = db.get(CandidateEventRecord, event_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Event not found")

    row.status = payload.status
    if payload.reviewer_note is not None:
        row.reviewer_note = payload.reviewer_note
    db.commit()
    db.refresh(row)
    return EventOut.model_validate(row)