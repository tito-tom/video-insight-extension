import base64
from dataclasses import dataclass

import cv2
import numpy as np

from app.schemas import FramePayload


@dataclass
class SampledFrame:
    frame_id: int
    timestamp_sec: float
    jpeg_bytes: bytes
    gray_small: np.ndarray


def _resize_bgr(frame_bgr: np.ndarray, max_width: int) -> np.ndarray:
    height, width = frame_bgr.shape[:2]
    if width <= max_width:
        return frame_bgr
    scale = max_width / float(width)
    new_size = (max_width, max(1, int(round(height * scale))))
    return cv2.resize(frame_bgr, new_size, interpolation=cv2.INTER_AREA)


def _encode_jpeg(frame_bgr: np.ndarray, jpeg_quality: int) -> bytes:
    ok, buffer = cv2.imencode(
        ".jpg", frame_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), int(jpeg_quality)]
    )
    if not ok:
        raise ValueError("Failed to encode frame as JPEG")
    return buffer.tobytes()


def _to_small_gray(frame_bgr: np.ndarray, size: tuple[int, int] = (160, 90)) -> np.ndarray:
    small = cv2.resize(frame_bgr, size, interpolation=cv2.INTER_AREA)
    return cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)


def compute_mean_frame_diff(frames: list[SampledFrame]) -> float:
    if len(frames) < 2:
        return 0.0
    diffs = [
        float(
            np.mean(
                np.abs(
                    frames[i].gray_small.astype(np.float32)
                    - frames[i - 1].gray_small.astype(np.float32)
                )
            )
        )
        for i in range(1, len(frames))
    ]
    return sum(diffs) / len(diffs)


def decode_b64_frames(
    payloads: list[FramePayload], max_width: int, jpeg_quality: int
) -> list[SampledFrame]:
    sampled: list[SampledFrame] = []
    for item in payloads:
        raw_b64 = item.image_b64.split(",", 1)[1] if "," in item.image_b64 else item.image_b64
        try:
            raw_bytes = base64.b64decode(raw_b64, validate=True)
        except Exception as exc:
            raise ValueError(f"Invalid base64 image for frame_id={item.frame_id}") from exc

        arr = np.frombuffer(raw_bytes, dtype=np.uint8)
        frame_bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame_bgr is None:
            raise ValueError(f"Could not decode image bytes for frame_id={item.frame_id}")

        resized = _resize_bgr(frame_bgr, max_width)
        sampled.append(
            SampledFrame(
                frame_id=item.frame_id,
                timestamp_sec=item.timestamp_sec,
                jpeg_bytes=_encode_jpeg(resized, jpeg_quality),
                gray_small=_to_small_gray(resized),
            )
        )
    return sampled
