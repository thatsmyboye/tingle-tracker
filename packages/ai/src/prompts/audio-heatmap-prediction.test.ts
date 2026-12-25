import { describe, expect, it } from "vitest";
import { buildAudioHeatmapPredictionPrompt, TRIGGER_FAMILY_SLUGS } from "./audio-heatmap-prediction";

const tags = [
  { slug: "whispering", label: "Whispering", category: "aural" as const },
  { slug: "tapping", label: "Tapping", category: "aural" as const },
  { slug: "scratching", label: "Scratching", category: "aural" as const },
  { slug: "liquid-sounds", label: "Liquid sounds", category: "aural" as const },
];

const base = {
  title: "Tapping and whispers",
  description: null,
  timedSegments: null,
  durationSeconds: 600,
  availableTags: tags,
};

describe("buildAudioHeatmapPredictionPrompt with detected triggers", () => {
  it("omits the trigger section when the worker sent none", () => {
    expect(buildAudioHeatmapPredictionPrompt(base)).not.toContain("Detected Triggers");
    expect(buildAudioHeatmapPredictionPrompt({ ...base, audioTriggers: [] })).not.toContain("Detected Triggers");
  });

  it("lists each window and offers only slugs that exist in the taxonomy", () => {
    const prompt = buildAudioHeatmapPredictionPrompt({
      ...base,
      audioTriggers: [
        {
          bucket_start_ms: 90_000,
          bucket_end_ms: 120_000,
          voice: "whispering",
          sounds: [{ family: "tapping and scratching", score: 0.912, coverage: 0.67 }],
        },
      ],
    });
    expect(prompt).toContain("[1:30] voice=whispering sounds=tapping and scratching (score 0.91, 67% of window)");
    expect(prompt).toContain("- tapping and scratching: tapping, scratching");
    expect(prompt).toContain("- liquid: liquid-sounds");
    // keyboard-typing and mouth-sounds are not in this taxonomy, so they are not offered
    expect(prompt).not.toContain("keyboard-typing");
    expect(prompt).not.toContain("- mouth sounds:");
    expect(prompt).toContain("Use the detected triggers as the primary signal");
  });

  it("maps every family to at least one slug", () => {
    for (const slugs of Object.values(TRIGGER_FAMILY_SLUGS)) expect(slugs.length).toBeGreaterThan(0);
  });
});
