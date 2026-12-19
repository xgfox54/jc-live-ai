"""Talking-face check during a meeting (src/face-live.mjs).

Runs as one long-lived process so the models load once. Each request line is a two-second clip taken from the live stream
(picture and sound) and the recording of the session that is being collected. The clip's sound is found in the last minutes
of that recording by normalised cross-correlation, which places the clip on the session clock the sentences use; the faces
are then found, named and scored for talking as in the post-meeting check (face_review.py).

Requests (one JSON object per line on stdin):
  {"type": "gallery", "detector": ..., "recognizer": ..., "talking": ..., "threads": 2, "gallery": [...]}
  {"type": "clip", "id": ..., "frames": [...], "audio": "clip.wav", "pcm": "audio.pcm", "from_ms": ..., "to_ms": ...}
Each request is answered with one JSON line.
"""
import json
import sys

import cv2
import numpy as np

from face_review import MIN_FACE, Gallery, Talking, clip, read_wave


def locate(sound, pcm, from_ms, to_ms):
    """Where the clip's sound starts in the recording (ms on the session clock) and how closely it matches (0 to 1)."""
    x = read_wave(sound).astype(np.float64)
    with open(pcm, "rb") as source:
        source.seek(int(from_ms) * 32)
        data = source.read(int(to_ms - from_ms) * 32)
    y = np.frombuffer(data[:len(data) // 2 * 2], dtype=np.int16).astype(np.float64)
    if len(x) < 8000 or len(y) < len(x):
        return None
    x -= x.mean()
    size = 1 << (len(x) + len(y) - 1).bit_length()
    product = np.fft.irfft(np.fft.rfft(y, size) * np.conj(np.fft.rfft(x, size)), size)[:len(y) - len(x) + 1]
    sums = np.concatenate([[0.0], np.cumsum(y)])
    squares = np.concatenate([[0.0], np.cumsum(y * y)])
    count = len(x)
    window_sum = sums[count:] - sums[:-count]
    energy = squares[count:] - squares[:-count] - window_sum * window_sum / count
    score = product / (np.sqrt(np.maximum(energy, 1e-9)) * np.linalg.norm(x) + 1e-9)
    best = int(np.argmax(score))
    return {"at_ms": round(from_ms + best / 16, 1), "score": round(float(score[best]), 4)}


def main():
    detector = recognizer = gallery = talking = None
    min_face, score = MIN_FACE, 0.8
    for line in sys.stdin:
        request = None
        try:
            request = json.loads(line)
            if request["type"] == "gallery":
                threads = int(request.get("threads", 2))
                cv2.setNumThreads(threads)
                detector = cv2.FaceDetectorYN.create(request["detector"], "", (320, 320), 0.8, 0.3, 5000)
                recognizer = cv2.FaceRecognizerSF.create(request["recognizer"], "")
                gallery = Gallery(detector, recognizer, request["gallery"])
                if talking is None:
                    talking = Talking(request["talking"], threads)
                min_face = int(request.get("min_face", MIN_FACE))
                reply = {"type": "gallery", "people": len(gallery.report), "embedded": sum(1 for item in gallery.report if item["embedded"])}
            else:
                place = locate(request["audio"], request["pcm"], request["from_ms"], request["to_ms"]) if request.get("pcm") else None
                tracks = clip(detector, recognizer, gallery, talking, request, min_face, score)
                reply = {"type": "clip", "id": request["id"], "locate": place, "tracks": tracks}
        except Exception as error:  # one bad request must not stop the check for every channel
            reply = {"type": "error", "id": request.get("id") if isinstance(request, dict) else None, "error": str(error)[:300]}
        sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
