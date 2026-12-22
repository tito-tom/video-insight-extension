from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import JSON, Boolean, DateTime, Float, ForeignKey, Integer, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

def _utcnow() -> datetime:
    return datetime.now(timezone.utc)

class Base(DeclarativeBase):
    pass

class Video(Base):
    __tablename__ = "videos"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    source_type: Mapped[str] = mapped_column(String(32), nullable=False)  # "upload" | "browser"
    source_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    duration_sec: Mapped[float | None] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    windows: Mapped[list["AnalysisWindow"]] = relationship(
        back_populates="video", cascade="all, delete-orphan"
    )
    events: Mapped[list["CandidateEventRecord"]] = relationship(
        back_populates="video", cascade="all, delete-orphan"
    )


class AnalysisWindow(Base):
    __tablename__ = "analysis_windows"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), index=True, nullable=False
    )
    window_index: Mapped[int] = mapped_column(Integer, index=True, nullable=False)
    start_sec: Mapped[float] = mapped_column(Float, nullable=False)
    end_sec: Mapped[float] = mapped_column(Float, nullable=False)
    is_static: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    mean_frame_diff: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    has_notable_activity: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    frame_ids_json: Mapped[list[int]] = mapped_column(JSON, default=list, nullable=False)
    vlm_model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    raw_refusal: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    video: Mapped["Video"] = relationship(back_populates="windows")
    events: Mapped[list["CandidateEventRecord"]] = relationship(
        back_populates="window", cascade="all, delete-orphan"
    )


class CandidateEventRecord(Base):
    __tablename__ = "candidate_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    video_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("videos.id", ondelete="CASCADE"), index=True, nullable=False
    )
    window_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("analysis_windows.id", ondelete="CASCADE"), index=True, nullable=False
    )

    event_label: Mapped[str] = mapped_column(String(255), nullable=False)
    visual_evidence: Mapped[str] = mapped_column(Text, nullable=False)
    start_sec: Mapped[float] = mapped_column(Float, nullable=False)
    end_sec: Mapped[float] = mapped_column(Float, nullable=False)
    evidence_frame_ids: Mapped[list[int]] = mapped_column(JSON, default=list, nullable=False)
    visibility: Mapped[str] = mapped_column(String(16), nullable=False)
    self_confidence: Mapped[float] = mapped_column(Float, nullable=False)

    status: Mapped[str] = mapped_column(String(24), index=True, nullable=False)
    filter_reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    overlap_supported: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    reviewer_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)

    video: Mapped["Video"] = relationship(back_populates="events")
    window: Mapped["AnalysisWindow"] = relationship(back_populates="events")