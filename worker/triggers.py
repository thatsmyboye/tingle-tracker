"""Trigger detection for the audio worker (optional).

Runs trigger_detect over the audio file already downloaded for /extract and folds its
10-second windows into the 30-second buckets the heatmap uses.

Off unless TRIGGER_DETECTION=1. It needs torch and transformers (requirements-triggers.txt)
and far more memory and CPU than the rest of the worker: about 1.8 GB for the model, and
roughly 0.4 s of one fast core per window, so the Fly machine must be made larger first.

Environment:
    TRIGGER_DETECTION   "1" to turn it on
    TRIGGER_MODEL       audio model name (default laion/larger_clap_general)
    TRIGGER_HOP         seconds between windows (default 5; 10 halves the work)
"""

import logging
import os
import threading

BUCKET_SECONDS = 30

log = logging.getLogger("tingle_audio_worker")
_lock = threading.Lock()
_state = None  # (trigger_detect module, prepared model, settings), loaded on first use


def enabled() -> bool:
    return os.environ.get("TRIGGER_DETECTION", "").strip() == "1"


def _load():
    global _state
    with _lock:
        if _state is None:
            import trigger_detect as td
            prepared = td.prepare(os.environ.get("TRIGGER_MODEL", "laion/larger_clap_general"))
            _state = (td, prepared, td.settings(hop=float(os.environ.get("TRIGGER_HOP", "5"))))
    return _state


def to_buckets(result: dict, families: list[str], is_active, bucket_s: int = BUCKET_SECONDS) -> list[dict]:
    """Fold a trigger_detect result into fixed buckets.

    A window belongs to the bucket that holds its midpoint. A voice type or sound family is
    reported for a bucket when at least two of its windows have it (one, if the bucket has
    fewer than three windows), so a single stray window does not mark 30 seconds.
    Buckets with nothing detected are left out."""
    by_bucket: dict[int, list[dict]] = {}
    for entry in result["timeline"]:
        middle = entry["t"] + result["window"] / 2
        by_bucket.setdefault(int(middle // bucket_s), []).append(entry)

    buckets = []
    for index in sorted(by_bucket):
        entries = by_bucket[index]
        needed = 2 if len(entries) >= 3 else 1

        voices: dict[str, int] = {}
        for entry in entries:
            if entry["voice"]:
                voices[entry["voice"]] = voices.get(entry["voice"], 0) + 1
        voice = max(voices, key=voices.get) if sum(voices.values()) >= needed else None

        sounds = []
        for family in families:
            hits = [e["scores"][family] for e in entries if is_active(e, family)]
            if len(hits) >= needed:
                sounds.append({
                    "family": family,
                    "score": round(max(hits), 3),
                    "coverage": round(len(hits) / len(entries), 2),
                })
        sounds.sort(key=lambda s: (-s["coverage"], -s["score"]))

        if voice or sounds:
            start = index * bucket_s
            buckets.append({
                "bucket_start_ms": start * 1000,
                "bucket_end_ms": int(min(start + bucket_s, max(result["duration"], start + 1)) * 1000),
                "voice": voice,
                "sounds": sounds,
            })
    return buckets


def detect(audio_path: str, deadline: float | None = None) -> dict | None:
    """Return {"buckets": [...], "truncated": bool}, or None when detection is off or fails.
    Never raises: the worker's acoustic features must still be returned."""
    if not enabled():
        return None
    try:
        td, (scorer, groups, labels, voice_names, sound_names), a = _load()
        result = td.analyze(audio_path, scorer, groups, labels, voice_names, sound_names, a, deadline=deadline)
        families = td.families_of(sound_names)
        buckets = to_buckets(result, families, lambda entry, family: td.active(entry, family, a))
        return {"buckets": buckets, "truncated": result["truncated"]}
    except Exception as err:  # noqa: BLE001 - any failure here is non-fatal by design
        log.error("trigger detection failed: %s", err)
        return None
