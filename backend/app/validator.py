import re

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import AnalysisWindow, CandidateEventRecord
from app.schemas import CandidateEvent, EventStatus

_STOPWORDS = frozenset(
    {"a", "an", "the", "is", "are", "of", "to", "in", "on", "at", "and", "with", "for"}
)


def _tokenize(text: str) -> set[str]:
    return {tok for tok in re.findall(r"[a-z0-9]+", text.lower()) if tok not in _STOPWORDS}


def _label_jaccard(label_a: str, label_b: str) -> float:
    tokens_a = _tokenize(label_a)
    tokens_b = _tokenize(label_b)
    if not tokens_a or not tokens_b:
        return 0.0
    return len(tokens_a & tokens_b) / len(tokens_a | tokens_b)


def validate_candidate_event(
    event: CandidateEvent,
    has_notable_activity: bool,
    valid_frame_ids: set[int],
    window_start_sec: float,
    window_end_sec: float,
    time_tolerance_sec: float = 0.5,
) -> tuple[EventStatus, str | None]:
    if not has_notable_activity:
        return "rejected", "window_marked_inactive"
    if event.end_sec < event.start_sec:
        return "rejected", "invalid_time_range"
    if (
        event.start_sec < window_start_sec - time_tolerance_sec
        or event.end_sec > window_end_sec + time_tolerance_sec
    ):
        return "rejected", "out_of_window_bounds"

    invalid_ids = sorted(set(event.evidence_frame_ids) - valid_frame_ids)
    if invalid_ids:
        return "rejected", f"invalid_frame_ids:{invalid_ids}"

    if event.visibility != "clear":
        return "needs_review", f"visibility_{event.visibility}"

    return "accepted", None


def apply_overlap_consensus(
    db: Session,
    video_id: str,
    current_window: AnalysisWindow,
    current_rows: list[CandidateEventRecord],
    min_jaccard: float = 0.25,
) -> None:
    if current_window.window_index == 0 or not current_rows:
        return

    prev_window = db.scalar(
        select(AnalysisWindow).where(
            AnalysisWindow.video_id == video_id,
            AnalysisWindow.window_index == current_window.window_index - 1,
        )
    )
    if prev_window is None or prev_window.is_static:
        return

    overlap_start = max(current_window.start_sec, prev_window.start_sec)
    overlap_end = min(current_window.end_sec, prev_window.end_sec)
    if overlap_end <= overlap_start:
        return

    prev_events = list(
        db.scalars(
            select(CandidateEventRecord).where(
                CandidateEventRecord.window_id == prev_window.id,
                CandidateEventRecord.status != "rejected",
            )
        )
    )

    for row in current_rows:
        if row.status == "rejected":
            continue

        event_overlap = max(
            0.0, min(row.end_sec, overlap_end) - max(row.start_sec, overlap_start)
        )
        duration = max(row.end_sec - row.start_sec, 0.1)
        in_overlap_zone = event_overlap >= 1.0 or (event_overlap / duration) >= 0.5
        if not in_overlap_zone:
            continue

        matched = False
        for prev in prev_events:
            time_overlap = min(row.end_sec, prev.end_sec) - max(row.start_sec, prev.start_sec)
            if time_overlap > 0.0 and _label_jaccard(row.event_label, prev.event_label) >= min_jaccard:
                row.overlap_supported = True
                prev.overlap_supported = True
                matched = True
                break

        if not matched and row.status == "accepted":
            row.status = "needs_review"
            row.filter_reason = "no_overlap_consensus"