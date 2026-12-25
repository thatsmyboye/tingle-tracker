import type {
  TriggerTag,
  TimedTranscriptSegment,
  AudioFeatureWindow,
  AudioTriggerWindow,
  AudioTriggerFamily,
} from "@tingle/types";

/**
 * Trigger tags each detected family or voice type can stand for. The detection model hears
 * the family reliably but not which member of it, so the prompt offers these as candidates
 * and the captions decide. Only slugs present in trigger_tags are ever shown to the model.
 */
export const TRIGGER_FAMILY_SLUGS: Record<AudioTriggerFamily | "whispering" | "soft speaking", string[]> = {
  whispering: ["whispering", "inaudible-whispering"],
  "soft speaking": ["soft-speaking"],
  "tapping and scratching": ["tapping", "scratching", "keyboard-typing"],
  "rustling and handling": ["crinkling", "page-turning"],
  "mouth sounds": ["mouth-sounds"],
  brushing: ["brushing", "hair-brushing"],
  liquid: ["liquid-sounds"],
};

// =============================================================================
// Prompt: Audio Heatmap Prediction
// Used by the audio.analyze Inngest job to generate a predicted tingle heatmap
// from timed captions before any real listener data exists.
// =============================================================================

export interface AudioHeatmapPredictionInput {
  title: string;
  description: string | null;
  /** Timed caption segments; null when captions are unavailable */
  timedSegments: TimedTranscriptSegment[] | null;
  durationSeconds: number;
  availableTags: Pick<TriggerTag, "slug" | "label" | "category">[];
  /** Per-window acoustic features from the Python worker; null when worker is unavailable */
  audioFeatures?: AudioFeatureWindow[] | null;
  /** Per-window triggers heard by the worker's detection model; null when it did not run */
  audioTriggers?: AudioTriggerWindow[] | null;
}

/** Serialise timed segments into a compact text block for the prompt */
function formatSegments(segments: TimedTranscriptSegment[]): string {
  // Keep at most 200 segments to stay within token budget
  return segments
    .slice(0, 200)
    .map((s) => {
      const mins = Math.floor(s.start_ms / 60000);
      const secs = Math.floor((s.start_ms % 60000) / 1000);
      const timestamp = `${mins}:${String(secs).padStart(2, "0")}`;
      return `[${timestamp}] ${s.text}`;
    })
    .join("\n");
}

/** Serialise audio features into a compact text block for the prompt */
function formatAudioFeatures(features: AudioFeatureWindow[]): string {
  // Cap at 120 windows (~1 hour) to stay within token budget
  return features
    .slice(0, 120)
    .map((f) => {
      const mins = Math.floor(f.bucket_start_ms / 60000);
      const secs = Math.floor((f.bucket_start_ms % 60000) / 1000);
      const ts = `${mins}:${String(secs).padStart(2, "0")}`;
      return `[${ts}] rms=${f.rms_energy.toFixed(4)} centroid=${Math.round(f.spectral_centroid)}Hz zcr=${f.zero_crossing_rate.toFixed(4)}`;
    })
    .join("\n");
}

/** Serialise detected triggers into a compact text block for the prompt */
function formatAudioTriggers(windows: AudioTriggerWindow[]): string {
  // Same cap as acoustic features (~1 hour)
  return windows
    .slice(0, 120)
    .map((w) => {
      const mins = Math.floor(w.bucket_start_ms / 60000);
      const secs = Math.floor((w.bucket_start_ms % 60000) / 1000);
      const ts = `${mins}:${String(secs).padStart(2, "0")}`;
      const sounds = w.sounds
        .map((s) => `${s.family} (score ${s.score.toFixed(2)}, ${Math.round(s.coverage * 100)}% of window)`)
        .join("; ");
      return `[${ts}] voice=${w.voice ?? "none"} sounds=${sounds || "none"}`;
    })
    .join("\n");
}

function buildTriggerBlock(
  windows: AudioTriggerWindow[] | null | undefined,
  availableSlugs: Set<string>
): string | null {
  if (!windows || windows.length === 0) return null;
  const candidates = Object.entries(TRIGGER_FAMILY_SLUGS)
    .map(([family, slugs]) => [family, slugs.filter((s) => availableSlugs.has(s))] as const)
    .filter(([, slugs]) => slugs.length > 0)
    .map(([family, slugs]) => `- ${family}: ${slugs.join(", ")}`)
    .join("\n");

  return `## Detected Triggers (audio model, per 30-second window)
An audio model listened to the video. Windows not listed had nothing detected.
Format: [timestamp] voice=<whispering | soft speaking | none> sounds=<family (score, share of window)>

Each detection names a family, not an exact trigger. Candidate slugs per family:
${candidates}

How to use these:
- They say which triggers are present, not how strong the tingle response is.
- Pick the slug within a family from the captions, title and description; when nothing settles it, use the first candidate.
- Higher score and a larger share of the window mean a more reliable detection. Treat a lone low-score detection as a hint.
- The model has false alarms (plain talking can read as rustling) and often misses brushing and liquid sounds, so captions can add or overrule a trigger.

${formatAudioTriggers(windows)}`;
}

export function buildAudioHeatmapPredictionPrompt(
  input: AudioHeatmapPredictionInput
): string {
  const tagList = input.availableTags
    .map((t) => `- ${t.slug} (${t.category}): ${t.label}`)
    .join("\n");

  const transcriptBlock = input.timedSegments
    ? `## Timed Captions (timestamp: text)\n${formatSegments(input.timedSegments)}`
    : "No captions available — use title, description, and audio features to estimate.";

  const audioBlock = input.audioFeatures && input.audioFeatures.length > 0
    ? `## Acoustic Features (per 30-second window)
Format: [timestamp] rms=<amplitude> centroid=<Hz> zcr=<zero-crossing-rate>

Interpretation:
- rms_energy: loudness (higher = louder; ASMR whispers typically 0.005–0.03)
- spectral_centroid: frequency character (lower ≈ bass/whisper; higher ≈ crisp/bright)
- zero_crossing_rate: texture (higher = noise/texture like tapping/crinkling; lower = pure tone)

ASMR signal patterns:
- Whispering/soft speaking: low rms + low zcr + low-mid centroid
- Tapping/crinkling/scratching: moderate rms + high zcr
- Near silence or deliberate pause: very low rms
- Page turning/plastic sounds: moderate rms + mid-high centroid

${formatAudioFeatures(input.audioFeatures)}`
    : null;

  const triggerBlock = buildTriggerBlock(
    input.audioTriggers,
    new Set(input.availableTags.map((t) => t.slug))
  );

  const totalMinutes = Math.ceil(input.durationSeconds / 60);
  const bucketSizeMs = 30_000;

  return `You are predicting which 30-second windows of an ASMR video will cause the strongest tingle response in listeners.

## Video Information
**Title:** ${input.title}
**Duration:** ${totalMinutes} minutes
${input.description ? `**Description:** ${input.description.slice(0, 500)}` : ""}

${transcriptBlock}

${audioBlock ?? "No acoustic feature data available."}
${triggerBlock ? `\n${triggerBlock}\n` : ""}
## Trigger Taxonomy
${tagList}

## Your Task
Identify the 30-second windows (buckets) most likely to trigger tingles. Focus on:
- Sustained soft whispering or slow speech sections
- Repetitive tactile sounds (tapping, crinkling, scratching, typing)
- Binaural or close-mic audio moments
- Roleplay or care scenarios
- Noticeably quiet, deliberate pacing

${
  triggerBlock
    ? "Use the detected triggers as the primary signal for which triggers are present and when. Use the acoustic features and captions to judge intensity and to choose the exact trigger within a family."
    : audioBlock
      ? "Use the acoustic features as primary signal — windows with low rms + low zcr strongly indicate whispering; high zcr indicates tactile triggers. Captions provide context for the trigger type."
      : ""
}

Return ONLY the notable peak buckets — windows where predicted intensity is 3.0 or higher.
Skip the intro/outro unless they contain strong ASMR activity.
Return at most 40 buckets.

Bucket size: ${bucketSizeMs}ms (30 seconds).

Each bucket object must have:
- \`bucket_start_ms\`: integer, milliseconds from start (multiple of ${bucketSizeMs})
- \`bucket_end_ms\`: integer, equals bucket_start_ms + ${bucketSizeMs}
- \`predicted_intensity\`: float 1.0–5.0 (3.0 minimum since you're only returning peaks)
- \`confidence\`: float 0.0–1.0
- \`dominant_trigger_slugs\`: array of 1–3 slugs — use ONLY canonical slugs that appear in the taxonomy above (the exact value before the category in each bullet, e.g. \`close-up\`, not labels like "Close-up shots"), do not invent new ones

Respond with ONLY a valid JSON array, no markdown or explanation.

Example:
[
  { "bucket_start_ms": 60000, "bucket_end_ms": 90000, "predicted_intensity": 4.2, "confidence": 0.85, "dominant_trigger_slugs": ["whispering", "close-up"] },
  { "bucket_start_ms": 150000, "bucket_end_ms": 180000, "predicted_intensity": 3.8, "confidence": 0.7, "dominant_trigger_slugs": ["tapping"] }
]`;
}
