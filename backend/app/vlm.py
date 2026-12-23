import base64
import json
import re

from openai import (
    APIConnectionError,
    APIError,
    APITimeoutError,
    BadRequestError,
    ContentFilterFinishReasonError,
    LengthFinishReasonError,
    OpenAI,
    RateLimitError,
    UnprocessableEntityError,
)
from pydantic import ValidationError

from app.config import settings
from app.sampler import SampledFrame
from app.schemas import WindowEventExtraction

SYSTEM_PROMPT = """You help human annotators spot interesting, observable moments in multi-person home/social video footage so they can author "Who..." QA questions (WhoDunnit Job 2).

You do NOT know participant names — never guess or invent names. The annotator will fill in real names from the roster.

What makes a GOOD moment (prioritize these):
- Identity: specific action on an object or appliance ("Who turned off the oven?", "Who opened the top cabinet?")
- Interaction: handing, passing, receiving, helping, pointing, showing ("Who handed someone the red cloth?")
- Role: leading, cooking, serving, hosting, organizing ("Who ran the group discussion?")
- Group / Order / Count: who sat together, who arrived/acted first, who did a task together

What to IGNORE (do NOT output these):
- Mundane filler: walking across a room, standing around, sitting idly, general talking or eating.
- Vague or opinion-based ideas ("Was someone cooking?", "Who was the best cook?").
- Off-camera or inferred events not directly visible in the frames.

Output rules:
- Return 0 to 4 genuinely interesting moments (max 5). If nothing notable happened, set has_notable_activity=false and candidate_events=[].
- event_label: Write ONE concise, pointable question idea starting with "Who" (max 12 words, specific & observable, no invented names; use "someone" or "[Person]" if a second person is needed).
- visual_evidence: Write ONE short visual cue (max 16 words) describing what is visibly happening so the annotator can spot it immediately. No frame-by-frame essays.
- evidence_frame_ids: Use ONLY exact integer frame IDs provided with the images.
- Keep start_sec and end_sec strictly within the provided window boundaries.
- Set visibility to "clear", "partial", or "ambiguous".
- self_confidence is a rough 0.0-1.0 estimate for how pointable/clear the moment is."""

JSON_SCHEMA_HINT = (
    "Return ONLY valid JSON matching this exact schema (no markdown fences, no extra prose):\n"
    '{"has_notable_activity": boolean, "candidate_events": ['
    '{"event_label": string, "visual_evidence": string, '
    '"start_sec": number, "end_sec": number, '
    '"evidence_frame_ids": [integer], '
    '"visibility": "clear" | "partial" | "ambiguous", '
    '"self_confidence": number}]}'
)


class VLMConfigError(RuntimeError):
    pass


class VLMRefusalError(RuntimeError):
    pass


class VLMOutputError(RuntimeError):
    pass


def _format_api_error(exc: Exception) -> str:
    body = getattr(exc, "body", None)
    status = getattr(exc, "status_code", None)
    if isinstance(body, dict):
        meta = body.get("metadata")
        if isinstance(meta, dict):
            provider = meta.get("provider_name")
            raw = meta.get("raw")
            detail = raw
            if isinstance(raw, str):
                try:
                    parsed_raw = json.loads(raw)
                    if isinstance(parsed_raw, dict):
                        err_obj = parsed_raw.get("error")
                        if isinstance(err_obj, dict) and err_obj.get("message"):
                            detail = str(err_obj["message"])
                        elif parsed_raw.get("message"):
                            detail = str(parsed_raw["message"])
                except json.JSONDecodeError:
                    pass
            if detail:
                prefix = f"[{provider}] " if provider else ""
                code_part = f"HTTP {status}: " if status else ""
                return f"{code_part}{prefix}{detail}"
    return str(exc)


OLLAMA_PREFIX = "ollama:"


def _resolve_provider(model_id: str) -> tuple[OpenAI, str, bool, dict | None]:
    """Return (client, provider_model_name, use_image_detail, extra_body) for API or local Ollama."""
    if model_id.startswith(OLLAMA_PREFIX):
        local_model = model_id[len(OLLAMA_PREFIX) :].strip() or settings.ollama_model
        client = OpenAI(
            api_key="ollama",
            base_url=settings.ollama_base_url,
            timeout=180.0,
        )
        return client, local_model, False, {"options": {"num_ctx": settings.ollama_num_ctx}}

    if not settings.openai_api_key:
        raise VLMConfigError("OPENAI_API_KEY is not configured in .env")
    client = OpenAI(
        api_key=settings.openai_api_key,
        base_url=settings.vlm_base_url or None,
        timeout=90.0,
    )
    return client, model_id, bool(settings.image_detail), None


def _build_user_content(
    window_start_sec: float,
    window_end_sec: float,
    frames: list[SampledFrame],
    include_detail: bool,
    context_note: str | None = None,
    include_json_hint: bool = False,
) -> list[dict]:
    header = (
        f"Window range: [{window_start_sec:.2f}s, {window_end_sec:.2f}s]. "
        f"Valid frame IDs: {[f.frame_id for f in frames]}."
    )
    if context_note:
        header += f"\nOptional page context (for reference only; report only visible events): {context_note}"
    if include_json_hint:
        header += f"\n\n{JSON_SCHEMA_HINT}"

    user_content: list[dict] = [{"type": "text", "text": header}]

    for frame in frames:
        b64 = base64.b64encode(frame.jpeg_bytes).decode("ascii")
        image_url_obj: dict[str, str] = {"url": f"data:image/jpeg;base64,{b64}"}
        if include_detail and settings.image_detail:
            image_url_obj["detail"] = settings.image_detail

        user_content.append(
            {"type": "text", "text": f"Frame {frame.frame_id} at {frame.timestamp_sec:.2f}s:"}
        )
        user_content.append({"type": "image_url", "image_url": image_url_obj})

    return user_content


def _extract_json_object(raw_text: str) -> str:
    cleaned = raw_text.strip()
    fence_match = re.search(r"```(?:json)?\s*(\{.*\})\s*```", cleaned, flags=re.DOTALL | re.IGNORECASE)
    if fence_match:
        return fence_match.group(1)

    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end != -1 and end > start:
        return cleaned[start : end + 1]
    return cleaned


def _parse_text_extraction(raw_text: str) -> WindowEventExtraction:
    candidate_json = _extract_json_object(raw_text)
    try:
        data = json.loads(candidate_json)
        return WindowEventExtraction.model_validate(data)
    except (json.JSONDecodeError, ValidationError) as exc:
        preview = raw_text.strip()[:300]
        raise VLMOutputError(
            f"VLM returned invalid structured JSON: {exc}. Preview: {preview}"
        ) from exc


def _call_json_fallback(
    client: OpenAI,
    model_name: str,
    window_start_sec: float,
    window_end_sec: float,
    frames: list[SampledFrame],
    include_detail: bool,
    context_note: str | None,
    extra_body: dict | None = None,
) -> WindowEventExtraction:
    user_content = _build_user_content(
        window_start_sec,
        window_end_sec,
        frames,
        include_detail=include_detail,
        context_note=context_note,
        include_json_hint=True,
    )
    try:
        completion = client.chat.completions.create(
            model=model_name,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_content},
            ],
            extra_body=extra_body,
        )
    except (BadRequestError, UnprocessableEntityError) as exc:
        if include_detail and settings.image_detail and "detail" in _format_api_error(exc).lower():
            return _call_json_fallback(
                client,
                model_name,
                window_start_sec,
                window_end_sec,
                frames,
                include_detail=False,
                context_note=context_note,
                extra_body=extra_body,
            )
        raise VLMOutputError(f"VLM request rejected: {_format_api_error(exc)}") from exc
    except (RateLimitError, APITimeoutError, APIConnectionError, APIError) as exc:
        raise VLMOutputError(f"VLM request failed: {_format_api_error(exc)}") from exc

    if not completion.choices:
        raise VLMOutputError("VLM returned no choices")

    message = completion.choices[0].message
    if getattr(message, "refusal", None):
        raise VLMRefusalError(str(message.refusal))

    content = message.content
    if not content:
        raise VLMOutputError("VLM returned empty content")
    if isinstance(content, list):
        content = "".join(
            part.get("text", "") if isinstance(part, dict) else str(part)
            for part in content
        )

    return _parse_text_extraction(content)


def analyze_window_frames(
    window_start_sec: float,
    window_end_sec: float,
    frames: list[SampledFrame],
    context_note: str | None = None,
    model: str | None = None,
) -> tuple[WindowEventExtraction, str]:
    requested_model = (model or "").strip() or settings.vlm_model
    client, model_name, include_detail, extra_body = _resolve_provider(requested_model)

    user_content = _build_user_content(
        window_start_sec,
        window_end_sec,
        frames,
        include_detail=include_detail,
        context_note=context_note,
    )

    try:
        completion = client.chat.completions.parse(
            model=model_name,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_content},
            ],
            response_format=WindowEventExtraction,
            extra_body=extra_body,
        )
    except (LengthFinishReasonError, ContentFilterFinishReasonError) as exc:
        raise VLMOutputError(f"VLM output halted: {exc}") from exc
    except (BadRequestError, UnprocessableEntityError) as exc:
        err_lower = _format_api_error(exc).lower()
        retry_without_detail = include_detail and "detail" in err_lower
        return (
            _call_json_fallback(
                client,
                model_name,
                window_start_sec,
                window_end_sec,
                frames,
                include_detail=False if retry_without_detail else include_detail,
                context_note=context_note,
                extra_body=extra_body,
            ),
            requested_model,
        )
    except (RateLimitError, APITimeoutError, APIConnectionError, APIError) as exc:
        raise VLMOutputError(f"VLM request failed: {_format_api_error(exc)}") from exc

    if not completion.choices:
        raise VLMOutputError("VLM returned no choices")

    message = completion.choices[0].message
    if message.refusal:
        raise VLMRefusalError(message.refusal)
    if message.parsed is not None:
        return message.parsed, requested_model

    if message.content:
        return _parse_text_extraction(message.content), requested_model

    return (
        _call_json_fallback(
            client,
            model_name,
            window_start_sec,
            window_end_sec,
            frames,
            include_detail=include_detail,
            context_note=context_note,
            extra_body=extra_body,
        ),
        requested_model,
    )