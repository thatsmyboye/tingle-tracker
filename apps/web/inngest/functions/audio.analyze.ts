import { z } from "zod";
import { inngest } from "@/inngest/client";
import { assertNotDormant } from "@/inngest/dormant";
import { getSupabaseServerClient } from "@tingle/database";
import {
  getAnthropicClient,
  CLAUDE_MODEL,
  buildAudioHeatmapPredictionPrompt,
  buildTriggerSlugResolver,
} from "@tingle/ai";
import { fetchYouTubeTimedTranscript } from "@/lib/youtube";
import { parseClaudeJsonArray } from "@/lib/parseClaudeJsonArray";
import type {
  PredictedHeatmapBucket,
  AudioFeatureWindow,
  AudioTriggerWindow,
  AudioAnalysisDiagnostics,
} from "@tingle/types";

// =============================================================================
// audio.analyze
// Triggered by "content/ingested" in parallel with content.process.
// Fetches timed captions + acoustic features, asks Claude to predict a tingle
// heatmap, and writes the result to insights_cache.predicted_heatmap.
//
// Deliberately does NOT touch insights_cache.report or insights_cache.status —
// those are owned by content.process.
// =============================================================================

const EventPayloadSchema = z.object({
  contentId: z.string().uuid(),
  creatorId: z.string().uuid(),
});

const PredictedBucketSchema = z.array(
  z.object({
    bucket_start_ms: z.number().int().nonnegative(),
    bucket_end_ms: z.number().int().positive(),
    predicted_intensity: z.number().min(1).max(5),
    confidence: z.number().min(0).max(1),
    dominant_trigger_slugs: z.array(z.string()).max(3),
  })
);

const AudioFeatureWindowSchema = z.array(
  z.object({
    bucket_start_ms: z.number().int().nonnegative(),
    bucket_end_ms: z.number().int().positive(),
    rms_energy: z.number().nonnegative(),
    spectral_centroid: z.number().nonnegative(),
    zero_crossing_rate: z.number().nonnegative(),
  })
);

// Optional in the worker response: present only when the worker runs trigger detection.
const AudioTriggerWindowSchema = z.array(
  z.object({
    bucket_start_ms: z.number().int().nonnegative(),
    bucket_end_ms: z.number().int().positive(),
    voice: z.enum(["whispering", "soft speaking"]).nullable(),
    sounds: z.array(
      z.object({
        family: z.enum([
          "tapping and scratching",
          "rustling and handling",
          "mouth sounds",
          "brushing",
          "liquid",
        ]),
        score: z.number().min(0).max(1),
        coverage: z.number().min(0).max(1),
      })
    ),
  })
);

type WorkerResult = {
  features: AudioFeatureWindow[] | null;
  triggers: AudioTriggerWindow[] | null;
  workerOk: boolean;
};

const WORKER_FAILED: WorkerResult = { features: null, triggers: null, workerOk: false };

type AudioWorkerStatus = "used" | "skipped_unconfigured" | "failed";

export const audioAnalyze = inngest.createFunction(
  { id: "audio.analyze", name: "Audio Analysis: Predict Tingle Heatmap", triggers: [{ event: "content/ingested" }] },
  async ({ event, step }) => {
    assertNotDormant("audio.analyze");
    const { contentId } = EventPayloadSchema.parse(event.data);
    const db = getSupabaseServerClient();

    try {
      // ---- 1. Fetch content metadata ------------------------------------------
      const contentMeta = await step.run("fetch-content-meta", async () => {
        const { data, error } = await db
          .from("content")
          .select("youtube_video_id, duration_seconds, transcript_available, title, description")
          .eq("id", contentId)
          .single();
        if (error || !data) throw new Error(`Content not found: ${error?.message}`);
        return data;
      });

      // ---- 2. Fetch timed transcript (best-effort) -----------------------------
      // Always attempt regardless of transcript_available flag — the Data API
      // misreports auto-generated captions as unavailable.
      const timedSegments = await step.run("fetch-timed-transcript", async () => {
        return fetchYouTubeTimedTranscript(contentMeta.youtube_video_id);
      });

      // ---- 3. Extract acoustic features via Python worker (best-effort) --------
      // Returns null when AUDIO_WORKER_URL is unset or the worker is unavailable.
      // The job proceeds with transcript-only analysis in that case.
      let audioWorkerStatus: AudioWorkerStatus = "skipped_unconfigured";

      const audioFeatures = await step.run("extract-audio-features", async () => {
        const workerUrl = process.env.AUDIO_WORKER_URL;
        if (!workerUrl) {
          console.log(`[audio.analyze] AUDIO_WORKER_URL not set — skipping worker for contentId=${contentId}`);
          return null;
        }

        const secret = process.env.AUDIO_WORKER_SECRET ?? "";
        // Trailing slash on AUDIO_WORKER_URL would otherwise produce `//extract` (404 on FastAPI).
        const workerBase = workerUrl.trim().replace(/\/+$/, "");

        // Separate fetch errors from response-processing errors so that transient
        // network/timeout failures are re-thrown and cause Inngest to retry the step,
        // while permanent failures (4xx, schema mismatch) return null and let the job
        // fall back to transcript-only analysis.
        let res: Response;
        try {
          console.log(
            `[audio.analyze] calling worker contentId=${contentId} videoId=${contentMeta.youtube_video_id} ` +
            `duration=${contentMeta.duration_seconds ?? 0}s`
          );
          res = await fetch(`${workerBase}/extract`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Worker-Secret": secret,
            },
            body: JSON.stringify({
              youtube_video_id: contentMeta.youtube_video_id,
              duration_seconds: contentMeta.duration_seconds ?? 0,
            }),
            // Stay under Vercel maxDuration=300s with buffer for Inngest + Fly wake-up.
            // Worker yt-dlp timeout is 720s — very long downloads may still fall back to captions-only.
            signal: AbortSignal.timeout(285_000),
          });
        } catch (err) {
          // AbortSignal.timeout() throws name="TimeoutError" in Node.js; name="AbortError" is
          // only thrown when controller.abort() is called manually.
          const isTimeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
          const msg = isTimeout
            ? `worker timed out after 285s for contentId=${contentId} videoId=${contentMeta.youtube_video_id}`
            : `worker fetch error for contentId=${contentId}: ${err instanceof Error ? err.message : String(err)}`;
          console.error(`[audio.analyze] ${msg}`);
          if (isTimeout) {
            // Timeout is content-specific (video too long for worker) — retrying will hit the
            // same wall. Fall back gracefully to transcript-only analysis instead.
            return WORKER_FAILED;
          }
          // Network errors are transient — re-throw so Inngest retries this step.
          throw new Error(`[audio.analyze] ${msg}`);
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => "(unreadable)");
          console.error(
            `[audio.analyze] worker HTTP ${res.status} for contentId=${contentId}: ${errBody.slice(0, 400)}`
          );
          if (res.status !== 503 && res.status >= 500) {
            // Non-503 5xx indicates a transient server-side failure — let Inngest retry the step.
            throw new Error(`[audio.analyze] worker HTTP ${res.status} for contentId=${contentId}`);
          }
          // 503 = YouTube bot-detection block: persistent without cookie/extractor config.
          // 4xx = permanent client error (bad payload, auth).
          // Both: fall back to transcript-only rather than burning retries.
          return WORKER_FAILED;
        }

        const data = await res.json() as { features?: unknown; triggers?: unknown };
        const parsed = AudioFeatureWindowSchema.safeParse(data.features);
        if (!parsed.success) {
          const sample = Array.isArray(data.features)
            ? JSON.stringify((data.features as unknown[])[0]).slice(0, 200)
            : String(data.features).slice(0, 200);
          console.error(
            `[audio.analyze] worker schema mismatch for contentId=${contentId}: ${parsed.error.message}; ` +
            `received ${Array.isArray(data.features) ? (data.features as unknown[]).length : "non-array"} items, ` +
            `sample=${sample}`
          );
          return WORKER_FAILED;
        }

        // Detected triggers are a bonus signal: a missing or malformed list never fails the step.
        let triggers: AudioTriggerWindow[] | null = null;
        if (data.triggers != null) {
          const parsedTriggers = AudioTriggerWindowSchema.safeParse(data.triggers);
          if (parsedTriggers.success) {
            triggers = parsedTriggers.data;
          } else {
            console.error(
              `[audio.analyze] worker trigger schema mismatch for contentId=${contentId}: ${parsedTriggers.error.message}`
            );
          }
        }
        console.log(
          `[audio.analyze] worker returned ${parsed.data.length} windows, ` +
          `${triggers ? triggers.length : "no"} trigger windows for contentId=${contentId}`
        );
        const result: WorkerResult = { features: parsed.data, triggers, workerOk: true };
        return result;
      });

      const audioFeaturesResult = audioFeatures as WorkerResult | null;

      const audioTriggersResolved: AudioTriggerWindow[] | null =
        audioFeaturesResult?.triggers && audioFeaturesResult.triggers.length > 0
          ? audioFeaturesResult.triggers
          : null;

      const rawFeatures: AudioFeatureWindow[] | null = audioFeaturesResult?.features ?? null;

      const audioFeaturesResolved: AudioFeatureWindow[] | null =
        rawFeatures && rawFeatures.length > 0 ? rawFeatures : null;

      if (audioFeaturesResult) {
        // "used" = worker was invoked and responded OK (even if it produced 0 windows).
        // "failed" = worker was invoked but returned an error or unreadable response.
        audioWorkerStatus = audioFeaturesResult.workerOk ? "used" : "failed";
      }

      // ---- 4. Fetch trigger tags + aliases -------------------------------------
      const { triggerTags, tagAliases } = await step.run("fetch-trigger-tags", async () => {
        const [tagsRes, aliasesRes] = await Promise.all([
          db.from("trigger_tags").select("id, slug, label, category, display_group"),
          db.from("trigger_tag_aliases").select("alias_slug, trigger_tag_id"),
        ]);
        if (tagsRes.error) throw new Error(`Failed to fetch trigger tags: ${tagsRes.error.message}`);
        if (aliasesRes.error) throw new Error(`Failed to fetch trigger tag aliases: ${aliasesRes.error.message}`);
        return { triggerTags: tagsRes.data ?? [], tagAliases: aliasesRes.data ?? [] };
      });

      const slugResolver = buildTriggerSlugResolver(triggerTags, tagAliases);

      // ---- 5. Guard: skip if there is no real signal to predict from ----------
      // Without transcript segments or audio features, Claude would hallucinate
      // a heatmap from title/description alone — that data is not trustworthy.
      if (!timedSegments?.length && !audioFeaturesResolved) {
        const diagnostics = {
          content_id: contentId,
          audio_worker_status: audioWorkerStatus,
          has_timed_segments: false,
          timed_segment_count: 0,
          has_audio_features: false,
          audio_feature_window_count: 0,
          audio_trigger_window_count: 0,
          predicted_bucket_count: 0,
          raw_slug_count: 0,
          unique_raw_slug_count: 0,
          unresolved_raw_slug_count: 0,
          unresolved_unique_slug_count: 0,
          canonical_bucket_count: 0,
          dropped_bucket_count: 0,
          dropped_bucket_ratio: 0,
          dropped_due_to_unresolved_only_count: 0,
          generated_at: new Date().toISOString(),
        } satisfies AudioAnalysisDiagnostics;
        await step.run("store-no-signal-status", async () => {
          const { error } = await db
            .from("insights_cache")
            .upsert(
              {
                content_id: contentId,
                audio_worker_status: audioWorkerStatus,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSONB lacks index signature
                audio_analysis_diagnostics: diagnostics as any,
              },
              { onConflict: "content_id" }
            );
          if (error) throw new Error(`Failed to store audio_worker_status: ${error.message}`);
        });
        return { contentId, skipped: true, reason: "No transcript segments or audio features available", audioWorkerStatus };
      }

      // ---- 6. Predict heatmap with Claude -------------------------------------
      const predictedBuckets = await step.run("predict-heatmap-with-claude", async () => {
        console.log(
          `[audio.analyze:predict] contentId=${contentId} segments=${timedSegments?.length ?? 0} audioFeatures=${audioFeaturesResolved?.length ?? 0}`
        );
        const prompt = buildAudioHeatmapPredictionPrompt({
          title: contentMeta.title,
          description: contentMeta.description ?? null,
          timedSegments,
          durationSeconds: contentMeta.duration_seconds ?? 0,
          availableTags: triggerTags,
          audioFeatures: audioFeaturesResolved,
          audioTriggers: audioTriggersResolved,
        });

        const anthropic = getAnthropicClient();
        const message = await anthropic.messages.create({
          model: CLAUDE_MODEL,
          max_tokens: 8192,
          messages: [{ role: "user", content: prompt }],
        });

        const rawText =
          message.content[0]?.type === "text" ? message.content[0].text : "";

        const parsed = parseClaudeJsonArray(rawText);

        return PredictedBucketSchema.parse(parsed);
      });

      let unresolvedRawSlugCount = 0;
      const canonicalBuckets = predictedBuckets
        .map((b) => {
          const dominant = [
            ...new Set(
              b.dominant_trigger_slugs
                .map((raw) => {
                  const resolved = slugResolver.resolve(raw)?.slug ?? null;
                  if (!resolved) unresolvedRawSlugCount += 1;
                  return resolved;
                })
                .filter((s): s is string => !!s)
            ),
          ].slice(0, 3);
          return { ...b, dominant_trigger_slugs: dominant };
        })
        .filter((b) => b.dominant_trigger_slugs.length > 0);

      const diagnostics = {
        content_id: contentId,
        audio_worker_status: audioWorkerStatus,
        has_timed_segments: (timedSegments?.length ?? 0) > 0,
        timed_segment_count: timedSegments?.length ?? 0,
        has_audio_features: (audioFeaturesResolved?.length ?? 0) > 0,
        audio_feature_window_count: audioFeaturesResolved?.length ?? 0,
        audio_trigger_window_count: audioTriggersResolved?.length ?? 0,
        predicted_bucket_count: predictedBuckets.length,
        raw_slug_count: predictedBuckets.reduce((sum, b) => sum + b.dominant_trigger_slugs.length, 0),
        unique_raw_slug_count: new Set(
          predictedBuckets.flatMap((b) => b.dominant_trigger_slugs.map((s) => s.trim().toLowerCase())).filter(Boolean)
        ).size,
        unresolved_raw_slug_count: unresolvedRawSlugCount,
        unresolved_unique_slug_count: 0,
        canonical_bucket_count: canonicalBuckets.length,
        dropped_bucket_count: Math.max(0, predictedBuckets.length - canonicalBuckets.length),
        dropped_bucket_ratio:
          predictedBuckets.length > 0
            ? Number(((predictedBuckets.length - canonicalBuckets.length) / predictedBuckets.length).toFixed(4))
            : 0,
        dropped_due_to_unresolved_only_count: Math.max(0, predictedBuckets.length - canonicalBuckets.length),
        generated_at: new Date().toISOString(),
      } satisfies AudioAnalysisDiagnostics;

      const unresolvedUnique = new Set(
        predictedBuckets
          .flatMap((b) => b.dominant_trigger_slugs.map((s) => s.trim().toLowerCase()))
          .filter(Boolean)
          .filter((slug) => slugResolver.resolve(slug) === null)
      ).size;
      diagnostics.unresolved_unique_slug_count = unresolvedUnique;

      console.log(
        `[audio.analyze:diagnostics] contentId=${contentId} predicted=${diagnostics.predicted_bucket_count} ` +
          `canonical=${diagnostics.canonical_bucket_count} rawSlugs=${diagnostics.raw_slug_count} ` +
          `unresolvedRaw=${diagnostics.unresolved_raw_slug_count} unresolvedUnique=${diagnostics.unresolved_unique_slug_count} ` +
          `timedSegments=${diagnostics.timed_segment_count} audioWindows=${diagnostics.audio_feature_window_count}`
      );

      if (canonicalBuckets.length === 0) {
        await step.run("store-audio-worker-status-only", async () => {
          const { error } = await db
            .from("insights_cache")
            .upsert(
              {
                content_id: contentId,
                audio_worker_status: audioWorkerStatus,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSONB lacks index signature
                audio_analysis_diagnostics: diagnostics as any,
              },
              { onConflict: "content_id" }
            );
          if (error) throw new Error(`Failed to store audio_worker_status: ${error.message}`);
        });
        return { contentId, skipped: true, reason: "No peak buckets with resolvable trigger slugs" };
      }

      // ---- 7. Persist predicted heatmap ----------------------------------------
      // Upsert only the predicted_heatmap column so content.process's report/status
      // fields are never overwritten, regardless of job ordering.
      await step.run("store-predicted-heatmap", async () => {
        // Mark source as "audio_features" when the worker contributed data,
        // "transcript_analysis" when falling back to captions/title only.
        const source: PredictedHeatmapBucket["source"] =
          audioFeaturesResolved != null ? "audio_features" : "transcript_analysis";

        const buckets: PredictedHeatmapBucket[] = canonicalBuckets.map((b) => ({
          ...b,
          source,
        }));

        const { error } = await db
          .from("insights_cache")
          .upsert(
            {
              content_id: contentId,
              audio_worker_status: audioWorkerStatus,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSONB lacks index signature
              audio_analysis_diagnostics: diagnostics as any,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSONB lacks index signature
              predicted_heatmap: buckets as any,
            },
            { onConflict: "content_id" }
          );

        if (error) throw new Error(`Failed to store predicted heatmap: ${error.message}`);
      });

      return {
        contentId,
        bucketsStored: canonicalBuckets.length,
        source: audioFeaturesResolved != null ? "audio_features" : "transcript_analysis",
        audioWorkerStatus,
      };
    } catch (err) {
      // audio.analyze errors are non-fatal — do not mark insights_cache as error.
      // content.process owns the status field.
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[audio.analyze] skipped contentId=${contentId}: ${reason}`);
      return { contentId, skipped: true, reason };
    }
  }
);
