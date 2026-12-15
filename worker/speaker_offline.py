"""CPU-only, meeting-local offline diarization and voice features; no network access."""

from __future__ import annotations

import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Final, NotRequired, TypedDict

import numpy as np
import sherpa_onnx
from numpy.typing import NDArray

RATE: Final = 16000
METHOD: Final = "offline-pyannote-windowed-v2"
# Recordings over six hours are analysed in equal windows of at most six hours: a 7.8-hour budget day (2026-11-24) exceeded
# the old six-hour limit and got no voice features at all. Shorter recordings stay whole, since clustering a whole meeting
# gave purer voice groups than 2-hour windows on the official-minutes gold (2026-12-15). Speaker numbers are local to a window
# ("voice-<window*100+speaker>").
WINDOW_S: Final = 21600
MAX_S: Final = 43200


@dataclass(frozen=True, slots=True)
class SpeechTurn:
    start: float
    end: float
    speaker: int


class Feature(TypedDict):
    segment_id: str
    session_id: str
    cluster: str
    voiced_s: float
    purity: float
    mixed: bool
    vector: list[float]
    turns: NotRequired[list[list[object]]]


def emit(completed: int, total: int) -> None:
    print(json.dumps({"completed": completed, "total": total}), flush=True)


def row_feature(
    segment_id: str, session_id: str, start: float, end: float,
    turns: list[SpeechTurn], audio: NDArray[np.float32],
    extractor: sherpa_onnx.SpeakerEmbeddingExtractor,
) -> Feature | None:
    """Use only one person's clean speech and refuse rows that contain a speaker change."""
    local = [SpeechTurn(max(start, t.start), min(end, t.end), t.speaker)
             for t in turns if t.end > start and t.start < end]
    durations: dict[int, float] = {}
    for turn in local:
        durations[turn.speaker] = durations.get(turn.speaker, 0.0) + turn.end - turn.start
    if not durations:
        return None
    ranked = sorted(durations.items(), key=lambda item: item[1], reverse=True)
    speaker, seconds = ranked[0]
    # Who spoke when inside a sentence holding a change of speaker, so the sentence can be split at the change
    # (final-speakers.mjs). Consecutive pieces of one voice are merged; pieces under 0.3 s are left out.
    changes: list[list[object]] = []
    for turn in sorted(local, key=lambda t: t.start):
        if turn.end - turn.start < 0.3:
            continue
        if changes and changes[-1][2] == f"voice-{turn.speaker}" and turn.start - int(changes[-1][1]) / 1000 <= 1.0:
            changes[-1][1] = round(turn.end * 1000)
        else:
            changes.append([round(turn.start * 1000), round(turn.end * 1000), f"voice-{turn.speaker}"])
    turns_out = changes if len({c[2] for c in changes}) > 1 else []
    overlap = any(a.speaker != b.speaker and min(a.end, b.end) - max(a.start, b.start) > 0.2
                  for i, a in enumerate(local) for b in local[i + 1:])
    mixed = overlap or (len(ranked) > 1 and ranked[1][1] >= 0.5)
    purity = seconds / sum(durations.values())
    pieces = [audio[int(t.start * RATE):int(t.end * RATE)] for t in local if t.speaker == speaker]
    samples = np.concatenate(pieces)[:RATE * 20]
    dim = extractor.dim
    if mixed or len(samples) < RATE * 2 or float(np.sqrt(np.mean(samples ** 2))) < 0.001:
        return {"segment_id": segment_id, "session_id": session_id, "cluster": f"voice-{speaker}",
                "voiced_s": min(seconds, end - start), "purity": purity, "mixed": True, "vector": [0.0] * dim,
                **({"turns": turns_out} if turns_out else {})}
    stream = extractor.create_stream()
    stream.accept_waveform(sample_rate=RATE, waveform=samples)
    stream.input_finished()
    if not extractor.is_ready(stream):
        return None
    vector = np.asarray(extractor.compute(stream), dtype=np.float32)
    norm = float(np.linalg.norm(vector))
    if vector.shape != (dim,) or norm == 0 or not np.isfinite(vector).all():
        raise RuntimeError("Invalid voice feature")
    return {"segment_id": segment_id, "session_id": session_id, "cluster": f"voice-{speaker}",
            "voiced_s": min(seconds, end - start), "purity": purity, "mixed": False,
            "vector": [round(float(x), 7) for x in vector / norm], **({"turns": turns_out} if turns_out else {})}


def run(request_file: Path, output_file: Path) -> None:
    """Read a private manifest created by Node; output features without names or transcript text."""
    request = json.loads(request_file.read_text(encoding="utf-8"))
    threads = int(request.get("threads", 2))
    threshold = float(request.get("cluster_threshold", 0.5))
    window_s = int(request.get("window_s", WINDOW_S))
    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=request["segmentation"], window_shift_ratio=0.5),
            num_threads=threads, provider="cpu",
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=request["embedding"], num_threads=threads, provider="cpu"),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=threshold),
        min_duration_on=0.3, min_duration_off=0.3,
    )
    if not config.validate():
        raise RuntimeError("Invalid offline speaker configuration")
    diarizer = sherpa_onnx.OfflineSpeakerDiarization(config)
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config.embedding)
    if extractor.dim != int(request.get("dim", 256)):
        raise RuntimeError("Unexpected embedding dimension")
    started = time.monotonic()
    features = []
    stats = []
    recordings = request["recordings"]
    for index, recording in enumerate(recordings):
        path = Path(recording["file"])
        if path.stat().st_size != recording["bytes"] or recording["bytes"] > 32000 * MAX_S:
            raise RuntimeError("Recording changed or exceeds twelve hours")
        audio = np.fromfile(path, dtype="<i2").astype(np.float32) / 32768.0
        windows = max(1, -(-len(audio) // (RATE * window_s)))
        span_s = -(-len(audio) // (RATE * windows))
        turns: list[SpeechTurn] = []
        for window in range(windows):
            offset = window * span_s
            piece = audio[offset * RATE:(offset + span_s) * RATE]
            if len(piece) < RATE:
                continue

            def progress(done: int, total: int, session_index: int = index, part: int = window, parts: int = windows) -> int:
                emit(session_index * 1000 + int((part + done / max(total, 1)) / parts * 800), len(recordings) * 1000)
                return 0

            result = diarizer.process(piece, callback=progress).sort_by_start_time()
            turns.extend(SpeechTurn(offset + float(t.start), min(offset + float(t.end), len(audio) / RATE), window * 100 + int(t.speaker))
                         for t in result)
        session_rows = [row for row in request["rows"] if row["session_id"] == recording["session_id"] and row["timeline_epoch"] == 0]
        for position, row in enumerate(session_rows):
            start, end = row["start_ms"] / 1000, row["end_ms"] / 1000
            if start < 0 or end <= start or end > len(audio) / RATE + 0.1:
                continue
            feature = row_feature(row["segment_id"], row["session_id"], start, end, turns, audio, extractor)
            if feature:
                features.append(feature)
            if position % 20 == 0:
                emit(index * 1000 + 800 + int(position / max(len(session_rows), 1) * 200), len(recordings) * 1000)
        stats.append({"session_id": recording["session_id"], "seconds": len(audio) / RATE, "windows": windows,
                      "speakers": len({t.speaker for t in turns}), "turns": len(turns)})
        emit((index + 1) * 1000, len(recordings) * 1000)
    output_file.write_text(json.dumps({"method": METHOD, "dim": extractor.dim, "features": features,
                                      "stats": {"sessions": stats, "elapsed_s": time.monotonic() - started,
                                                "provider": "cpu", "threads": threads}}, allow_nan=False), encoding="utf-8")


if __name__ == "__main__":
    run(Path(sys.argv[1]), Path(sys.argv[2]))
