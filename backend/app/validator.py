from app.schemas import CandidateEvent, EventStatus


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
