"""Cohere Transcribe 2 worker for src/engine.mjs, speaking the line protocol of worker/src/main.rs.

Usage: python cohere_worker.py RUNTIME_DIRECTORY MODEL cpu|gpu
Each request line holds id, pcm (base64, mono 16 kHz s16le, at most 30 seconds), prompt and decode. The model has no prompt
and decodes greedily, so prompt and decode are accepted and not used. Korean is fixed.
"""
import base64
import json
import os
import re
import sys
import time
from array import array
from pathlib import Path

LINE_LIMIT = 1_500_000
MAX_BYTES = 16_000 * 2 * 30
# The library rejects audio under 20 ms; nothing shorter than 100 ms holds a word.
MIN_BYTES = 16_000 * 2 // 10
FIELDS = {"id", "pcm", "prompt", "decode"}
SENTENCE_END = re.compile(r"[.?!…]+[\"'”’)]*$")
PAUSE_MS = 600


def pieces(text, words, end_ms):
    """Split the text at sentence ends and pauses, with the word times. Joining the pieces gives the text back.

    The speaker review (src/speaker-acoustics.mjs) cuts a sentence between pieces when the voice changes.
    """
    text = " ".join(text.split())
    if not text:
        return []
    tokens = text.split(" ")
    times = [(max(0, int(start)), min(end_ms, int(end))) for start, end in words]
    usable = len(times) == len(tokens) and all(start <= end for start, end in times) and all(
        left[0] <= right[0] for left, right in zip(times, times[1:], strict=False))
    if not usable:
        return [{"start_ms": 0, "end_ms": end_ms, "text": text}]
    groups = [[0]]
    for index in range(1, len(tokens)):
        pause = times[index][0] - times[index - 1][1]
        if SENTENCE_END.search(tokens[index - 1]) or pause >= PAUSE_MS:
            groups.append([])
        groups[-1].append(index)
    return [{"start_ms": times[group[0]][0], "end_ms": max(times[group[0]][0], times[group[-1]][1]),
             "text": (" " if number else "") + " ".join(tokens[index] for index in group)}
            for number, group in enumerate(groups)]


def read_audio(request):
    """Return the checked PCM bytes of a request."""
    if not isinstance(request["pcm"], str) or not isinstance(request["prompt"], str):
        raise ValueError("pcm and prompt must be text")
    if request.get("decode") is not None and not isinstance(request["decode"], dict):
        raise ValueError("decode must be an object")
    try:
        pcm = base64.b64decode(request["pcm"], validate=True)
    except ValueError as error:
        raise ValueError("PCM must be base64") from error
    if not pcm or len(pcm) > MAX_BYTES or len(pcm) % 2:
        raise ValueError("PCM must contain at most 30 seconds of mono 16 kHz s16le")
    return pcm


def parse(line):
    """Read one request. A line that is not a request ends the worker, as in the Whisper worker."""
    request = json.loads(line)
    if not isinstance(request, dict) or not isinstance(request.get("id"), str) or not {"pcm", "prompt"} <= set(request) <= FIELDS:
        raise ValueError("Invalid request")
    return request


def load_library(directory):
    """Import the bindings from the runtime directory with its own CUDA 12 libraries first on the search path."""
    library = directory / "lib"
    os.environ["TRANSCRIBE_LIBRARY"] = str(library / "transcribe.dll")
    os.environ["PATH"] = str(library) + os.pathsep + os.environ.get("PATH", "")
    if hasattr(os, "add_dll_directory"):
        os.add_dll_directory(str(library))
    sys.path.insert(0, str(directory / "python"))
    import transcribe_cpp
    return transcribe_cpp


def main():
    """Load the model once and answer requests until the input closes."""
    directory, model_path, device = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), sys.argv[3]
    if device not in {"cpu", "gpu"}:
        raise SystemExit("device must be cpu or gpu")
    # Replies use the original standard output; anything a library prints goes to the error log.
    replies = os.fdopen(os.dup(1), "wb", buffering=0)
    os.dup2(2, 1)

    def send(value):
        replies.write(json.dumps(value).encode("ascii") + b"\n")

    started = time.perf_counter()
    library = load_library(directory)
    backend = "cuda" if device == "gpu" else "cpu"
    model = library.Model(str(model_path), backend=backend)
    session = model.session()
    loaded = time.perf_counter()

    def transcribe(pcm):
        if len(pcm) < MIN_BYTES:
            return []
        samples = array("f", [value / 32768.0 for value in array("h", pcm)])
        try:
            result = session.run(samples, language="ko", timestamps="word")
        except library.OutputTruncated as error:
            result = error.partial_result
        return pieces(result.text, [(word.t0_ms, word.t1_ms) for word in result.words], len(pcm) // 32)

    transcribe(bytes(320_000))
    send({"ready": True, "load_ms": round((loaded - started) * 1000), "warmup_ms": round((time.perf_counter() - loaded) * 1000),
          "gpu_requested": device == "gpu", "backend": backend, "beam": 1, "flash_attention": False,
          "engine": "transcribe.cpp-" + library.__version__, "model": model_path.name, "batch": 1,
          "timestamp_quality": "chunk-envelope"})
    while line := sys.stdin.buffer.readline(LINE_LIMIT + 1):
        if len(line) > LINE_LIMIT:
            raise SystemExit("request limit exceeded")
        request = parse(line)
        begin = time.perf_counter()
        spans, problem = [], None
        # Any other failure (GPU memory, a lost device) ends the worker: the engine keeps the audio, starts the worker again
        # and repeats the request. An error reply would leave a gap in the record.
        try:
            spans = transcribe(read_audio(request))
        except ValueError as error:
            problem = str(error)
        send({"id": request["id"], "spans": spans, "inference_ms": round((time.perf_counter() - begin) * 1000), "error": problem})
    session.close()
    model.close()
    # The CUDA libraries can fail while the interpreter unloads them; every reply is already written.
    sys.stderr.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
