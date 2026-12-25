#!/usr/bin/env python3
r"""
ASMR trigger detection prototype (Tingle Tracker audio layer), version 6
========================================================================

Slices each audio or video file into short windows and reports two things for
every window, so a voice and a sound can both be reported for the same moment:

  Voice     whispering, soft speaking, or none. The audio model (CLAP) decides
            whether a quiet voice is present. Pitch decides which kind: soft
            speech has a pitch, a whisper does not.
  Sound     one of five families, or none:
                tapping and scratching
                rustling and handling   (packets, pages, fabric, small objects)
                mouth sounds
                brushing
                liquid                  (pouring, dripping, spraying)

Why families: on hand-checked videos the model named the right family about
80% of the time but the exact sound only about 57% of the time. Brushing and
liquid are the weakest families and are often missed.

Changes in version 6 (the thresholds below were checked on general sound clips and
simulated whispers, not on ASMR videos, so re-run --truth on the hand-checked videos):
  * A sound family now also needs a minimum absolute match to one of its descriptions
    (--min-match). Before, a window that matched nothing was given to the least bad family.
  * More "no trigger" descriptions: plain talking, hiss, outdoor ambience, other noise.
  * Windows quieter than --silence are reported as nothing (pure silence read as brushing).
  * Pitch detection ignores rumble below 60 Hz, counts a pitch only when it is held for
    about 0.1 s (a knock or tap rings briefly; a voice holds), and works on steady sounds.
    The values come out a little lower, so the default --voiced moved from 0.19 to 0.17.
  * Audio is decoded as a stream, so memory no longer grows with the length of the file.
  * --truth counts a file with no triggers when the CSV lists it with trigger "none", and
    warns about trigger names it does not know.

SETUP (once, in PowerShell)
    pip install torch --index-url https://download.pytorch.org/whl/cu124
    pip install transformers numpy
    ffmpeg must be on PATH (check with: ffmpeg -version)

USAGE
    python trigger_detect.py C:\asmr_test                    # every media file in a folder
    python trigger_detect.py video1.mp4 video2.m4a
    python trigger_detect.py C:\asmr_test --truth labels.csv # also measure accuracy

OUTPUT
    A new folder under trigger_runs\ with <file>.triggers.json for each input:
        segments: [{"trigger", "start", "end", "peak_score"}]   times in seconds
        timeline: one entry per window:
            voice            "whispering", "soft speaking" or null
            voice_score      how sure the model is that a quiet voice is present
            voiced_fraction  share of the window that is pitched sound (smoothed)
            sound            the strongest sound family over the threshold, or null
            scores           score for every sound family
            match            for every sound family, its best raw similarity to one of
                             its descriptions. A family below --min-match is not reported.
            level_db         loudness of the window (dB below full scale)
            detail           score for each exact sound inside the families. Kept for
                             later work; not reliable enough to show to users.
            raw              the model's raw similarity to every description, kept so
                             thresholds can be retuned later without rerunning
    With --truth, also accuracy.md: precision and recall per voice type and family.

HAND LABELS FOR --truth (CSV with a header row; a moment can have several rows)
    file,start,end,trigger
    video1.mp4,0,95,whispering
    video1.mp4,40,95,rustling and handling
    video2.mp4,0,0,none
    An exact sound name (tapping, page turning, ...) is also accepted and is
    counted under its family. A file with no triggers at all needs one row with the
    trigger "none" (start and end are ignored), or it is left out of the accuracy.
    Only files that appear in the CSV are measured.

TUNING
    --threshold        score a sound family needs to count (default 0.40)
    --voice-threshold  score needed to say a quiet voice is present (default 0.50)
    --voiced           pitched share above which a voice is soft speaking and not
                       whispering (default 0.17, judged over 5 neighboring windows)
    --min-match        raw similarity a sound family needs to one of its descriptions
                       (default 0.15; 0 turns this off). Raise it for fewer false alarms.
    --silence          windows quieter than this many dB are reported as nothing (default -70)
    --triggers         JSON file replacing the built-in sounds:
                       {"name": "description"} or {"name": ["description", ...]}.
                       Names listed in FAMILIES are grouped; others stand alone.

Nothing is deleted or overwritten; every run gets a new folder.
"""

import argparse
import csv
import datetime as dt
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SAMPLE_RATE = 48000  # what the CLAP models expect
MEDIA = {".mp3", ".m4a", ".wav", ".flac", ".ogg", ".opus", ".aac", ".mp4", ".mkv", ".webm", ".mov"}

VOICE = {
    "whispering": "a person whispering quietly close to the microphone",
    "soft speaking": "a person speaking in a soft, gentle voice",
}
# Each sound has several descriptions. A window's score for the sound is the average of its
# match to each one, which is steadier than relying on a single wording.
SOUNDS = {
    "tapping": ["fingernails tapping on a hard surface",
                "tapping on glass, plastic or wood with fingertips",
                "rhythmic tapping sounds"],
    "scratching": ["fingernails slowly dragging and scratching across a surface",
                   "scratching a rough textured surface"],
    "brushing": ["a soft brush stroking a microphone",
                 "a brush being swept across skin or a surface",
                 "a hairbrush moving through hair"],
    "crinkling": ["crinkling a plastic wrapper or foil",
                  "plastic packaging being handled and squeezed",
                  "a crinkly plastic bag"],
    "page turning": ["turning the pages of a book",
                     "flipping through the pages of a magazine"],
    "mouth sounds": ["lip smacking and kissing sounds",
                     "mouth clicks and tongue clicking",
                     "wet mouth sounds"],
    "water": ["water being poured into a cup",
              "liquid pouring or dripping",
              "running water"],
    "spraying": ["a spray bottle being sprayed"],
    # Experimental catch-all, so miscellaneous rustles are not forced into page turning.
    "object handling": ["small objects being picked up and handled",
                        "soft rustling of fabric or woven material",
                        "a plastic object being handled and turned over"],
}
# The model reliably hears which family a sound belongs to, but not which member of the
# family it is (it cannot tell page turning from a crinkling packet). Results are reported
# by family. A sound that is not listed here is its own family.
FAMILIES = {
    "tapping": "tapping and scratching", "scratching": "tapping and scratching",
    "crinkling": "rustling and handling", "page turning": "rustling and handling",
    "object handling": "rustling and handling",
    "mouth sounds": "mouth sounds",
    "brushing": "brushing",
    "water": "liquid", "spraying": "liquid",
}

# What each layer is compared against. A window that matches these best has no trigger in that layer.
NO_VOICE = {
    "none: objects only": "sounds of objects being handled with no voice",
    "none: silence": "silence or very faint room noise",
    "none: music": "music playing",
    "none: normal speech": "a person talking at normal volume",
    "none: other": ["animal sounds", "traffic, engines or machinery", "a loud noise"],
    "none: hiss": ["white noise or microphone hiss", "static background noise"],
    "none: outdoors": "outdoor ambience such as wind, rain or birds",
}
NO_SOUND = {
    "none: voice only": "a person whispering or speaking softly with no other sounds",
    "none: silence": "silence or very faint room noise",
    "none: music": "music playing",
    "none: speech": ["a person talking", "someone reading aloud", "speech"],
    "none: other": ["animal sounds", "traffic, engines or machinery", "a loud noise"],
    "none: hiss": ["white noise or microphone hiss", "static background noise"],
    "none: outdoors": "outdoor ambience such as wind, rain or birds",
}


def free_path(path):
    path = Path(path)
    if not path.exists():
        return path
    for i in range(2, 10000):
        candidate = path.with_name(f"{path.stem}_{i}{path.suffix}")
        if not candidate.exists():
            return candidate
    raise RuntimeError(f"no free name for {path}")


def stream_windows(path, size_s, hop_s, info):
    """Decode any media file to mono 48 kHz with ffmpeg and yield (start_seconds, samples)
    for each window, including a short final one. Only one window is held in memory.
    Sets info["duration"] in seconds once the file has been read to the end."""
    import numpy as np
    size, hop = int(size_s * SAMPLE_RATE), int(hop_s * SAMPLE_RATE)
    cmd = ["ffmpeg", "-v", "error", "-i", str(path), "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE),
           "-f", "f32le", "-"]
    with tempfile.TemporaryFile() as errors:
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errors, stdin=subprocess.DEVNULL)
        except FileNotFoundError:
            sys.exit("ffmpeg was not found on PATH. Install it, then try again.")
        buffer, start, total, finished = np.zeros(0, dtype=np.float32), 0, 0, False
        try:
            while True:
                data = proc.stdout.read(hop * 4)
                data = data[:len(data) // 4 * 4]
                if not data:
                    finished = True
                    break
                block = np.frombuffer(data, dtype=np.float32)
                total += len(block)
                buffer = np.concatenate([buffer, block])
                while len(buffer) >= size:
                    yield start / SAMPLE_RATE, buffer[:size]
                    buffer, start = buffer[hop:], start + hop
            while len(buffer) >= SAMPLE_RATE:  # skip a tail shorter than one second
                yield start / SAMPLE_RATE, buffer[:size]
                buffer, start = buffer[hop:], start + hop
        finally:
            proc.stdout.close()
            if not finished:  # the caller stopped early
                proc.kill()
            proc.wait()
        if proc.returncode != 0:
            errors.seek(0)
            raise RuntimeError(errors.read().decode("utf-8", "replace")[-300:])
    info["duration"] = total / SAMPLE_RATE


def level_db(audio):
    """Loudness of a window in dB below full scale (0 is the loudest possible)."""
    import numpy as np
    return 20 * math.log10(max(float(np.sqrt(np.mean(np.square(audio, dtype=np.float64)))), 1e-10))


def voiced_fraction(audio, sr, frame_s=0.04, hop_s=0.02, fmin=70, fmax=400, peak=0.5,
                    min_run=5, drift=0.2, rumble_hz=60):
    """Share of non-silent frames that carry a held pitch. Whispering has almost none.

    A frame counts only when it sits in a run of at least min_run frames (about 0.1 s) whose
    pitch moves by less than drift from frame to frame. A voice holds its pitch that long;
    a knock, a tap or a drip rings for a frame or two and is not counted."""
    import numpy as np
    step = max(1, sr // 16000)
    x = audio[:len(audio) // step * step].reshape(-1, step).mean(axis=1)  # average, then downsample
    sr2 = sr // step
    n, hop = int(frame_s * sr2), int(hop_s * sr2)
    if len(x) < n:
        return 0.0
    idx = np.arange(0, len(x) - n + 1, hop)[:, None] + np.arange(n)[None, :]
    frames = x[idx]
    frames = frames - frames.mean(axis=1, keepdims=True)
    energy = (frames ** 2).mean(axis=1)
    # Frames well above the quietest tenth are live. The second limit keeps a sound of
    # steady loudness, which has no quiet frames to compare against, from counting as silent.
    floor = min(np.percentile(energy, 10) * 4, np.percentile(energy, 90) * 0.1)
    live = energy > max(floor, 1e-9)
    if not live.any():
        return 0.0
    power = np.abs(np.fft.rfft(frames * np.hanning(n), 2 * n, axis=1)) ** 2
    power[:, :math.ceil(rumble_hz * 2 * n / sr2)] = 0  # rumble and hum below the voice range
    ac = np.fft.irfft(power, axis=1)[:, :n]
    ac = ac / np.maximum(ac[:, :1], 1e-12)
    lo, hi = int(sr2 / fmax), int(sr2 / fmin)
    lag = ac[:, lo:hi].argmax(axis=1) + lo
    pitched = live & (ac[:, lo:hi].max(axis=1) > peak)
    held, start = 0, None
    for i in range(len(pitched) + 1):
        follows = (i < len(pitched) and pitched[i]
                   and (start is None or abs(int(lag[i]) - int(lag[i - 1])) <= drift * lag[i - 1]))
        if follows:
            start = i if start is None else start
            continue
        if start is not None and i - start >= min_run:
            held += i - start
        start = i if i < len(pitched) and pitched[i] else None
    return float(held / live.sum())


def smooth(values, width=5):
    """Median over neighboring windows. The kind of voice rarely changes every few seconds."""
    half = width // 2
    out = []
    for i in range(len(values)):
        near = sorted(values[max(0, i - half):i + half + 1])
        out.append(near[len(near) // 2])
    return out


def softmax(logits):
    top = max(logits)
    exps = [math.exp(v - top) for v in logits]
    total = sum(exps)
    return [e / total for e in exps]


class Scorer:
    """Wraps the CLAP model: text descriptions in, per-window similarities out."""

    def __init__(self, model_name, descriptions):
        import torch
        from transformers import ClapModel, ClapProcessor
        self.torch = torch
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        print(f"Loading {model_name} on {self.device} ...")
        self.model = ClapModel.from_pretrained(model_name).to(self.device).eval()
        self.processor = ClapProcessor.from_pretrained(model_name)
        self.scale = float(self.model.logit_scale_a.exp())
        with torch.no_grad():
            inputs = self.processor(text=descriptions, return_tensors="pt", padding=True).to(self.device)
            self.text = self._norm(self._tensor(self.model.get_text_features(**inputs)))

    @staticmethod
    def _tensor(out):
        return out if hasattr(out, "shape") else out.pooler_output

    @staticmethod
    def _norm(t):
        return t / t.norm(dim=-1, keepdim=True)

    def score(self, chunks):
        """Return one list per chunk: cosine similarity to every description."""
        torch = self.torch
        with torch.no_grad():
            try:
                inputs = self.processor(audio=chunks, sampling_rate=SAMPLE_RATE, return_tensors="pt")
            except TypeError:  # older transformers versions name the argument "audios"
                inputs = self.processor(audios=chunks, sampling_rate=SAMPLE_RATE, return_tensors="pt")
            audio = self._norm(self._tensor(self.model.get_audio_features(**inputs.to(self.device))))
            return (audio @ self.text.T).cpu().tolist()


def analyze(path, scorer, groups, labels, voice_names, sound_names, a, deadline=None):
    """Score one file. groups maps each name to the positions of its descriptions.

    deadline is an optional time.monotonic() value. Once it passes, the rest of the file is
    left unread and the result covers only the part analyzed ("truncated": true)."""
    info = {}
    starts, sims, voiced, levels, batch = [], [], [], [], []

    def flush():
        sims.extend(scorer.score(batch))
        batch.clear()

    stream = stream_windows(path, a.window, a.hop, info)
    for start, chunk in stream:
        if deadline is not None and time.monotonic() > deadline:
            stream.close()
            break
        starts.append(start)
        voiced.append(voiced_fraction(chunk, SAMPLE_RATE))
        levels.append(level_db(chunk))
        batch.append(chunk)
        if len(batch) >= a.batch:
            flush()
    if batch:
        flush()
    voiced = smooth(voiced)
    truncated = "duration" not in info
    duration = (starts[-1] + a.window if starts else 0.0) if truncated else info["duration"]

    def layer(row, wanted, nothing):
        """Softmax over one layer's descriptions plus its 'nothing here' descriptions."""
        keys = list(wanted) + list(nothing)
        probs = softmax([scorer.scale * sum(row[i] for i in groups[k]) / len(groups[k]) for k in keys])
        return dict(zip(keys, probs))

    timeline = []
    for start, row, pitch, level in zip(starts, sims, voiced, levels):
        entry = {"t": round(start, 2), "voice": None, "voice_score": None,
                 "voiced_fraction": round(pitch, 2), "sound": None, "scores": {}, "match": {},
                 "level_db": round(level, 1), "silent": level < a.silence}
        if voice_names:
            probs = layer(row, voice_names, NO_VOICE)
            present = sum(probs[v] for v in voice_names)
            entry["voice_score"] = round(present, 3)
            if present >= a.voice_threshold and not entry["silent"]:
                if set(voice_names) == set(VOICE):
                    entry["voice"] = "soft speaking" if pitch >= a.voiced else "whispering"
                else:
                    entry["voice"] = max(voice_names, key=probs.get)
        if sound_names:
            probs = layer(row, sound_names, NO_SOUND)
            family, match = {}, {}
            for s in sound_names:
                name = FAMILIES.get(s, s)
                family[name] = family.get(name, 0.0) + probs[s]
                match[name] = max(match.get(name, -1.0), max(row[i] for i in groups[s]))
            entry["scores"] = {f: round(v, 3) for f, v in family.items()}
            entry["match"] = {f: round(v, 3) for f, v in match.items()}
            heard = [f for f in family if active(entry, f, a)]
            if heard:
                entry["sound"] = max(heard, key=family.get)
            entry["detail"] = {s: round(probs[s], 3) for s in sound_names}
        entry["raw"] = {n: round(v, 4) for n, v in zip(labels, row)}
        timeline.append(entry)

    return {"file": Path(path).name, "duration": round(duration, 2), "truncated": truncated,
            "window": a.window, "hop": a.hop,
            "threshold": a.threshold, "voice_threshold": a.voice_threshold, "voiced_cutoff": a.voiced,
            "min_match": a.min_match, "silence_db": a.silence,
            "model_scale": round(scorer.scale, 3),
            "segments": segments(timeline, voice_names + families_of(sound_names), a, duration),
            "timeline": timeline}


def families_of(sound_names):
    """The family names for a list of sounds, in order, without repeats."""
    return list(dict.fromkeys(FAMILIES.get(s, s) for s in sound_names))


def active(entry, trigger, a):
    """Whether a window counts for a voice type or a sound family."""
    if trigger in VOICE:
        return entry["voice"] == trigger
    return (not entry["silent"] and entry["scores"].get(trigger, 0.0) >= a.threshold
            and entry["match"].get(trigger, 0.0) >= a.min_match)


def strength(entry, trigger):
    return entry["voice_score"] if trigger in VOICE else entry["scores"][trigger]


def segments(timeline, triggers, a, duration):
    """Merge neighboring active windows of the same trigger into segments."""
    found = []
    for trigger in triggers:
        current = None
        for entry in timeline:
            if active(entry, trigger, a):
                end = min(entry["t"] + a.window, duration)
                if current and entry["t"] <= current["end"] + a.gap:
                    current["end"] = end
                    current["peak_score"] = max(current["peak_score"], strength(entry, trigger))
                else:
                    current = {"trigger": trigger, "start": entry["t"], "end": end,
                               "peak_score": strength(entry, trigger)}
                    found.append(current)
    for seg in found:
        seg["start"], seg["end"] = round(seg["start"], 2), round(seg["end"], 2)
    return sorted((s for s in found if s["end"] - s["start"] >= a.min_length), key=lambda s: s["start"])


def accuracy(results, truth_path, triggers, a):
    """Compare detections with hand labels, window by window. Returns markdown text."""
    truth, unknown = {}, set()
    with open(truth_path, newline="", encoding="utf-8-sig") as f:
        for row in csv.DictReader(f):
            labels = truth.setdefault(row["file"].strip(), [])
            name = row["trigger"].strip().lower()
            name = FAMILIES.get(name, name)
            if name in ("none", ""):  # lists a file that has no triggers
                continue
            if name not in triggers:
                unknown.add(name)
                continue
            labels.append((float(row["start"]), float(row["end"]), name))
    counts = {t: {"tp": 0, "fp": 0, "fn": 0} for t in triggers}
    labeled_files = 0
    for result in results:
        labels = truth.get(result["file"])
        if labels is None:
            continue
        labeled_files += 1
        for entry in result["timeline"]:
            middle = entry["t"] + result["window"] / 2
            for trigger in triggers:
                said = active(entry, trigger, a)
                real = any(s <= middle < e and name == trigger for s, e, name in labels)
                key = "tp" if said and real else "fp" if said else "fn" if real else None
                if key:
                    counts[trigger][key] += 1
    lines = [f"# Trigger detection accuracy ({labeled_files} labeled file(s), threshold {a.threshold})", "",
             "Precision: of the windows it flagged, how many were right. Recall: of the real ones, how many it found.",
             "", "| Trigger | Precision | Recall | Correct | False alarms | Missed |", "| --- | --- | --- | --- | --- | --- |"]
    for trigger, c in counts.items():
        if not any(c.values()):
            continue
        p = c["tp"] / (c["tp"] + c["fp"]) if c["tp"] + c["fp"] else None
        r = c["tp"] / (c["tp"] + c["fn"]) if c["tp"] + c["fn"] else None
        pct = lambda v: "n/a" if v is None else f"{v:.0%}"
        lines.append(f"| {trigger} | {pct(p)} | {pct(r)} | {c['tp']} | {c['fp']} | {c['fn']} |")
    if labeled_files == 0:
        lines.append("\nNo file names in the labels matched the files analyzed.")
    if unknown:
        lines.append("\nLabel rows skipped because the trigger name is not known: " + ", ".join(sorted(unknown)))
    return "\n".join(lines) + "\n"


def build_parser():
    p = argparse.ArgumentParser(description="ASMR trigger detection prototype")
    p.add_argument("inputs", nargs="+", help="audio or video files, or folders of them")
    p.add_argument("--out", default=str(HERE / "trigger_runs"), help="where run folders are created")
    p.add_argument("--model", default="laion/larger_clap_general")
    p.add_argument("--triggers", help="JSON file of {name: description} replacing the built-in object sounds")
    p.add_argument("--window", type=float, default=10.0, help="window length in seconds (default 10)")
    p.add_argument("--hop", type=float, default=5.0, help="step between windows in seconds (default 5)")
    p.add_argument("--threshold", type=float, default=0.40, help="score a sound family needs (default 0.40)")
    p.add_argument("--voice-threshold", type=float, default=0.50, help="score needed for a quiet voice (default 0.50)")
    p.add_argument("--voiced", type=float, default=0.17,
                   help="pitched share above which a voice is soft speaking, not whispering (default 0.17)")
    p.add_argument("--min-match", type=float, default=0.15,
                   help="raw similarity a sound family needs to one of its descriptions (default 0.15, 0 = off)")
    p.add_argument("--silence", type=float, default=-70.0,
                   help="windows quieter than this many dB are reported as nothing (default -70)")
    p.add_argument("--gap", type=float, default=5.0, help="merge segments closer than this many seconds")
    p.add_argument("--min-length", type=float, default=10.0, help="drop segments shorter than this")
    p.add_argument("--batch", type=int, default=16, help="windows per GPU batch")
    p.add_argument("--truth", help="CSV of hand labels to measure accuracy against")
    return p


def settings(**overrides):
    """The default thresholds as an object, for code that calls analyze() directly."""
    a = build_parser().parse_args(["-"])
    for name, value in overrides.items():
        if not hasattr(a, name):
            raise TypeError(f"unknown setting: {name}")
        setattr(a, name, value)
    return a


def prepare(model_name, sounds=None, voice=None):
    """Load the model and embed every description once.
    Returns (scorer, groups, labels, voice_names, sound_names) for analyze()."""
    sounds = dict(SOUNDS) if sounds is None else sounds
    voice = dict(VOICE) if voice is None else voice
    groups, labels, descriptions = {}, [], []
    for name, texts in {**voice, **sounds, **NO_VOICE, **NO_SOUND}.items():
        texts = [texts] if isinstance(texts, str) else list(texts)
        groups[name] = list(range(len(descriptions), len(descriptions) + len(texts)))
        labels += [name if len(texts) == 1 else f"{name} | {t}" for t in texts]
        descriptions += texts
    return Scorer(model_name, descriptions), groups, labels, list(voice), list(sounds)


def main():
    a = build_parser().parse_args()

    files = []
    for item in a.inputs:
        path = Path(item)
        if path.is_dir():
            files += sorted(f for f in path.iterdir() if f.suffix.lower() in MEDIA)
        elif path.is_file():
            files.append(path)
        else:
            sys.exit(f"not found: {path}")
    if not files:
        sys.exit("No media files found.")

    sounds = json.loads(Path(a.triggers).read_text(encoding="utf-8")) if a.triggers else dict(SOUNDS)
    voice = {k: sounds.pop(k) for k in list(sounds) if k in VOICE} if a.triggers else dict(VOICE)
    scorer, groups, labels, voice_names, sound_names = prepare(a.model, sounds, voice)

    base = Path(os.environ.get("QUEUE_OUTPUT_DIR") or a.out)
    run_dir = free_path(base / f"{dt.datetime.now():%Y%m%d-%H%M%S}_triggers")
    run_dir.mkdir(parents=True)

    results = []
    for path in files:
        print(f"Analyzing {path.name} ...")
        try:
            result = analyze(path, scorer, groups, labels, voice_names, sound_names, a)
        except Exception as e:
            print(f"  SKIPPED: {e}")
            continue
        results.append(result)
        free_path(run_dir / f"{path.stem}.triggers.json").write_text(json.dumps(result, indent=1), encoding="utf-8")
        totals = {}
        for seg in result["segments"]:
            totals[seg["trigger"]] = totals.get(seg["trigger"], 0) + seg["end"] - seg["start"]
        summary = ", ".join(f"{t} {s:.0f}s" for t, s in sorted(totals.items(), key=lambda kv: -kv[1])) or "no triggers found"
        print(f"  {result['duration'] / 60:.1f} min: {summary}")

    if a.truth and results:
        report = accuracy(results, a.truth, list(voice) + families_of(list(sounds)), a)
        free_path(run_dir / "accuracy.md").write_text(report, encoding="utf-8")
        print("\n" + report)
    print(f"Results saved in {run_dir}")


if __name__ == "__main__":
    main()
