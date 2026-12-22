from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

VisibilityLevel = Literal["clear", "partial", "ambiguous"]
EventStatus = Literal["accepted", "needs_review", "rejected"]

# --- VLM Structured Output Schema ---

class CandidateEvent(BaseModel):
    event_label: str
    visual_evidence: str
    start_sec: float
    end_sec: float
    evidence_frame_ids: list[int] = Field(min_length=1)
    visibility: VisibilityLevel
    self_confidence: float = Field(ge=0.0, le=1.0)


class WindowEventExtraction(BaseModel):
    has_notable_activity: bool
    candidate_events: list[CandidateEvent] = Field(default_factory=list, max_length=5)

# --- API Request / Response Schemas ---

class FramePayload(BaseModel):
    frame_id: int
    timestamp_sec: float
    image_b64: str


class WindowAnalyzeRequest(BaseModel):
    video_id: str | None = None
    title: str = "Browser capture"
    source_url: str | None = None
    window_index: int = Field(default=0, ge=0)
    window_start_sec: float = Field(ge=0.0)
    window_end_sec: float = Field(ge=0.0)
    context_note: str | None = Field(default=None, max_length=1000)
    model: str | None = Field(default=None, max_length=128)
    frames: list[FramePayload] = Field(min_length=1, max_length=48)

    @model_validator(mode="after")
    def check_time_range(self) -> "WindowAnalyzeRequest":
        if self.window_end_sec < self.window_start_sec:
            raise ValueError("window_end_sec must be >= window_start_sec")
        return self


class ReviewUpdateRequest(BaseModel):
    status: EventStatus
    reviewer_note: str | None = None


class EventOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    video_id: str
    window_id: int
    event_label: str
    visual_evidence: str
    start_sec: float
    end_sec: float
    evidence_frame_ids: list[int]
    visibility: VisibilityLevel
    self_confidence: float
    status: EventStatus
    filter_reason: str | None
    overlap_supported: bool
    reviewer_note: str | None
    created_at: datetime


class WindowResultOut(BaseModel):
    window_id: int
    video_id: str
    window_index: int
    start_sec: float
    end_sec: float
    is_static: bool
    mean_frame_diff: float
    has_notable_activity: bool
    vlm_model: str | None = None
    raw_refusal: str | None
    events: list[EventOut]


class ModelOption(BaseModel):
    id: str
    label: str


class ModelsListResponse(BaseModel):
    default_model: str
    models: list[ModelOption]


class VideoAnalyzeResponse(BaseModel):
    video_id: str
    title: str
    duration_sec: float
    windows_processed: int
    windows_skipped_static: int
    windows: list[WindowResultOut]


class VideoOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    source_type: str
    source_url: str | None
    duration_sec: float | None
    created_at: datetime