"""Talking-face check for the post-meeting speaker review (src/face-review.mjs).

A council replay often shows two people side by side (the member asking and the official answering) and people seated
behind them, so a face on screen is not the speaker. Each clip is two seconds of the replay at 25 frames per second with its
sound. Faces are found with YuNet and named with SFace (opencv/opencv_zoo, MIT and Apache-2.0) against the reference
photographs; the face that is talking is found with Light-ASD (Junhua-Liao/Light-ASD, MIT, weights trained on
AVA-ActiveSpeaker), which reads the face crops together with the sound. The caller decides what a result means.

Usage: python face_review.py request.json output.json
"""
import json
import math
import os
import sys
import wave

import cv2
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "light_asd"))

MIN_FACE = 40  # pixels; smaller faces (people seated at the back) carry too little detail for a match
CROP_SCALE = 0.40  # Light-ASD's crop around a face (Columbia_test.py cropScale)


def load(path, longest=None):
    data = np.fromfile(path, dtype=np.uint8)
    image = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if image is None:
        return None
    if longest:
        height, width = image.shape[:2]
        scale = longest / max(height, width)
        if scale < 1 or (scale > 1 and max(height, width) < 320):
            image = cv2.resize(image, (round(width * scale), round(height * scale)), interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC)
    return image


def detect(detector, image, threshold):
    height, width = image.shape[:2]
    detector.setInputSize((width, height))
    detector.setScoreThreshold(threshold)
    _, found = detector.detect(image)
    return [] if found is None else [row for row in found]


def unit(vector):
    return vector / max(np.linalg.norm(vector), 1e-9)


def mfcc(signal, rate=16000):
    """python_speech_features 0.6 mfcc() with its defaults (13 coefficients, 25 ms windows every 10 ms, 26 filters,
    NFFT 512, pre-emphasis 0.97, lifter 22, log energy in place of the first coefficient), which Light-ASD was trained on."""
    signal = np.asarray(signal, dtype=np.float64)
    signal = np.append(signal[0], signal[1:] - 0.97 * signal[:-1])
    length, step, nfft, filters = 400, 160, 512, 26
    count = 1 if len(signal) <= length else 1 + int(math.ceil((len(signal) - length) / step))
    padded = np.concatenate([signal, np.zeros((count - 1) * step + length - len(signal))])
    indices = np.arange(length)[None, :] + np.arange(count)[:, None] * step
    power = np.square(np.abs(np.fft.rfft(padded[indices], nfft))) / nfft
    energy = power.sum(axis=1)
    energy = np.where(energy == 0, np.finfo(float).eps, energy)
    mel = np.linspace(2595 * np.log10(1 + 0 / 700), 2595 * np.log10(1 + (rate / 2) / 700), filters + 2)
    bins = np.floor((nfft + 1) * (700 * (10 ** (mel / 2595) - 1)) / rate)
    bank = np.zeros((filters, nfft // 2 + 1))
    for j in range(filters):
        for i in range(int(bins[j]), int(bins[j + 1])):
            bank[j, i] = (i - bins[j]) / (bins[j + 1] - bins[j])
        for i in range(int(bins[j + 1]), int(bins[j + 2])):
            bank[j, i] = (bins[j + 2] - i) / (bins[j + 2] - bins[j + 1])
    features = power @ bank.T
    features = np.log(np.where(features == 0, np.finfo(float).eps, features))
    n = np.arange(filters)
    dct = np.cos(np.pi * np.outer(np.arange(filters), 2 * n + 1) / (2 * filters)) * np.sqrt(2 / filters)
    dct[0] /= np.sqrt(2)
    features = (features @ dct.T)[:, :13]
    features *= 1 + 11 * np.sin(np.pi * np.arange(13) / 22)
    features[:, 0] = np.log(energy)
    return features


def read_wave(path):
    with wave.open(path, "rb") as source:
        if source.getframerate() != 16000 or source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise ValueError("16 kHz mono 16-bit sound expected")
        return np.frombuffer(source.readframes(source.getnframes()), dtype=np.int16)


def smooth(values, kernel=13):
    """scipy.signal.medfilt with zero padding, as Light-ASD smooths the face boxes."""
    values = np.asarray(values, dtype=np.float64)
    half = kernel // 2
    padded = np.concatenate([np.zeros(half), values, np.zeros(half)])
    return np.array([np.median(padded[i:i + kernel]) for i in range(len(values))])


def overlap(a, b):
    ax, ay, aw, ah = a[:4]
    bx, by, bw, bh = b[:4]
    w = min(ax + aw, bx + bw) - max(ax, bx)
    h = min(ay + ah, by + bh) - max(ay, by)
    if w <= 0 or h <= 0:
        return 0.0
    inter = w * h
    return inter / (aw * ah + bw * bh - inter)


class Gallery:
    def __init__(self, detector, recognizer, people):
        self.keys, vectors, self.report = [], [], []
        for person in people:
            used = 0
            for path in person.get("images", []):
                image = load(path, longest=640)
                if image is None:
                    continue
                found = detect(detector, image, 0.7)
                if not found:
                    continue
                face = max(found, key=lambda row: row[2] * row[3])  # a portrait holds one face; the largest is the subject
                self.keys.append(person["key"])
                vectors.append(unit(recognizer.feature(recognizer.alignCrop(image, face)).flatten()))
                used += 1
            for vector in person.get("vectors", []):  # faces enrolled from earlier meetings
                self.keys.append(person["key"])
                vectors.append(unit(np.asarray(vector, dtype=np.float32)))
                used += 1
            self.report.append({"key": person["key"], "embedded": used})
        self.matrix = np.stack(vectors) if vectors else np.zeros((0, 128), np.float32)

    def match(self, vector):
        if not len(self.keys):
            return {}, {}
        per_person = {}
        for key, score in zip(self.keys, self.matrix @ vector):
            per_person[key] = max(per_person.get(key, -1.0), float(score))
        ranked = sorted(per_person.items(), key=lambda item: -item[1])
        best = {"key": ranked[0][0], "similarity": round(ranked[0][1], 4)}
        second = {"key": ranked[1][0], "similarity": round(ranked[1][1], 4)} if len(ranked) > 1 else {}
        return best, second


class Talking:
    def __init__(self, weights, threads):
        import torch
        from model.Model import ASD_Model
        torch.set_num_threads(threads)
        self.torch = torch
        self.model = ASD_Model()
        self.fc = torch.nn.Linear(128, 2)
        state = torch.load(weights, map_location="cpu", weights_only=True)
        model_state = {k[len("model."):]: v for k, v in state.items() if k.startswith("model.")}
        missing = self.model.load_state_dict(model_state, strict=True)
        self.fc.load_state_dict({"weight": state["lossAV.FC.weight"], "bias": state["lossAV.FC.bias"]})
        self.model.eval()

    def scores(self, audio, faces):
        """Per-frame logits of the talking class for one face track (faces: T x 112 x 112 grey, 25 per second)."""
        torch = self.torch
        length = min((audio.shape[0] - audio.shape[0] % 4) / 100, faces.shape[0] / 25)
        audio = audio[:int(round(length * 100))]
        faces = faces[:int(round(length * 25))]
        if faces.shape[0] < 5:
            return None
        with torch.no_grad():
            a = self.model.forward_audio_frontend(torch.FloatTensor(audio).unsqueeze(0))
            v = self.model.forward_visual_frontend(torch.FloatTensor(faces).unsqueeze(0))
            out = self.model.forward_audio_visual_backend(a, v)
            return self.fc(out)[:, 1].numpy()


def tracks_of(detector, recognizer, paths, min_face, score):
    tracks, frames = [], []
    for index, path in enumerate(paths):
        image = load(path)
        frames.append(image)
        if image is None:
            continue
        for face in detect(detector, image, score):
            if min(face[2], face[3]) < min_face:
                continue
            candidates = [t for t in tracks if index - t["frames"][-1] <= 2 and overlap(t["boxes"][-1], face) >= 0.3]
            track = max(candidates, key=lambda t: overlap(t["boxes"][-1], face), default=None)
            if track is None or track["frames"][-1] == index:
                track = {"frames": [], "boxes": [], "vectors": []}
                tracks.append(track)
            track["frames"].append(index)
            track["boxes"].append(face)
            if len(track["frames"]) % 8 == 1 and len(track["vectors"]) < 4:
                track["vectors"].append(unit(recognizer.feature(recognizer.alignCrop(image, face)).flatten()))
    return tracks, frames


def crops(track, frames):
    """Light-ASD's crop (Columbia_test.py crop_video): a square around the smoothed box, padded, 224 then the middle 112."""
    sizes = smooth([max(b[2], b[3]) / 2 for b in track["boxes"]])
    ys = smooth([b[1] + b[3] / 2 for b in track["boxes"]])
    xs = smooth([b[0] + b[2] / 2 for b in track["boxes"]])
    out = []
    for i, index in enumerate(track["frames"]):
        bs = sizes[i]
        pad = int(bs * (1 + 2 * CROP_SCALE))
        image = np.pad(frames[index], ((pad, pad), (pad, pad), (0, 0)), "constant", constant_values=(110, 110))
        my, mx = ys[i] + pad, xs[i] + pad
        face = image[int(my - bs):int(my + bs * (1 + 2 * CROP_SCALE)), int(mx - bs * (1 + CROP_SCALE)):int(mx + bs * (1 + CROP_SCALE))]
        if face.size == 0:
            return None
        grey = cv2.resize(cv2.cvtColor(face, cv2.COLOR_BGR2GRAY), (224, 224))
        out.append(grey[56:168, 56:168])
    return np.stack(out)


def clip(detector, recognizer, gallery, talking, item, min_face, score):
    tracks, frames = tracks_of(detector, recognizer, item["frames"], min_face, score)
    audio = mfcc(read_wave(item["audio"])) if item.get("audio") else None
    height, width = next((f.shape[:2] for f in frames if f is not None), (1, 1))
    out = []
    for track in tracks:
        if len(track["frames"]) < 10 or not track["vectors"]:
            continue
        first, last = track["frames"][0], track["frames"][-1]
        # A track must be continuous for Light-ASD; a gap of a frame or two is filled with the previous box.
        filled_frames, filled_boxes = [], []
        for index, box in zip(track["frames"], track["boxes"]):
            while filled_frames and filled_frames[-1] + 1 < index:
                filled_frames.append(filled_frames[-1] + 1)
                filled_boxes.append(filled_boxes[-1])
            filled_frames.append(index)
            filled_boxes.append(box)
        faces = crops({"frames": filled_frames, "boxes": filled_boxes}, frames)
        logits = None
        if audio is not None and faces is not None:
            logits = talking.scores(audio[first * 4:(last + 1) * 4], faces)
        vector = unit(np.mean(track["vectors"], axis=0))
        best, second = gallery.match(vector)
        size = float(max(max(b[2], b[3]) for b in track["boxes"]) / max(width, height))
        out.append({"frames": len(track["frames"]), "first": int(first), "size": round(size, 4),
                    "center_x": round(float(np.mean([b[0] + b[2] / 2 for b in track["boxes"]]) / width), 4),
                    "talking": None if logits is None else round(float(np.mean(logits)), 3),
                    "talking_share": None if logits is None else round(float(np.mean(logits > 0)), 3),
                    "best": best, "second": second, "vector": [round(float(v), 5) for v in vector]})
    out.sort(key=lambda t: -(t["talking"] if t["talking"] is not None else -99))
    return out


def main():
    request = json.load(open(sys.argv[1], encoding="utf-8"))
    threads = int(request.get("threads", 2))
    cv2.setNumThreads(threads)
    detector = cv2.FaceDetectorYN.create(request["detector"], "", (320, 320), 0.8, 0.3, 5000)
    recognizer = cv2.FaceRecognizerSF.create(request["recognizer"], "")
    gallery = Gallery(detector, recognizer, request["gallery"])
    talking = Talking(request["talking"], threads)
    min_face, score = int(request.get("min_face", MIN_FACE)), float(request.get("score", 0.8))
    clips = []
    for index, item in enumerate(request["clips"]):
        try:
            clips.append({"id": item["id"], "tracks": clip(detector, recognizer, gallery, talking, item, min_face, score)})
        except (OSError, ValueError, EOFError, wave.Error) as error:
            clips.append({"id": item["id"], "error": str(error)[:200], "tracks": []})
        if (index + 1) % 20 == 0:
            print(json.dumps({"completed": index + 1, "total": len(request["clips"])}), flush=True)
    json.dump({"gallery": gallery.report, "clips": clips}, open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False)


if __name__ == "__main__":
    main()
