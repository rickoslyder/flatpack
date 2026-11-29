/**
 * Manifest generator
 * Creates FLATPACK_MANIFEST.json with accurate file mapping, failure accounting, and statistics.
 */

import type {
  FlatpackManifest,
  ManifestFileEntry,
  ManifestSummary,
  ManifestSettings,
  ProcessingPlan,
  FlatpackConfig,
} from "../types/index.js";
import { MANIFEST_VERSION } from "../constants/index.js";

/**
 * Options for manifest generation
 */
export interface ManifestOptions {
  /** Input folder/ZIP name */
  inputName: string;
  /** Processing start time */
  startTime: Date;
  /** Processing end time */
  endTime?: Date;
}

/**
 * Emitted part metadata for a chunked file
 */
export interface ChunkPartResult {
  outputName: string;
  wordCount: number;
  outputSize: number;
  partNumber: number;
}

/**
 * Result of processing a single file
 */
export interface FileResult {
  success: boolean;
  wordCount: number;
  outputSize: number;
  totalParts?: number;
  chunkParts?: ChunkPartResult[];
  error?: string;
}

/**
 * Generate the manifest from a processing plan and optional per-file execution results.
 */
export function generateManifest(
  plan: ProcessingPlan,
  config: FlatpackConfig,
  options: ManifestOptions,
  results?: Map<string, FileResult>
): FlatpackManifest {
  const entries: ManifestFileEntry[] = [];
  const processedAt = options.endTime || new Date();
  const duration = Math.max(0, processedAt.getTime() - options.startTime.getTime());

  // Record emitted bundle word counts keyed by lowercased bundle outputName so
  // calculateManifestSummary counts each shared bundle output ONCE (never N×).
  const bundleOutputWordCounts = new Map<string, number>();
  const bundleById = new Map(plan.bundles.map((b) => [b.id, b]));
  for (const bundle of plan.bundles) {
    const bRes = results?.get(bundle.id);
    if (bRes && bRes.success) {
      bundleOutputWordCounts.set(bundle.outputName.toLowerCase(), bRes.wordCount);
    }
  }

  for (const planned of plan.files) {
    const directResult = results?.get(planned.source.relativePath);
    const bundleResult = planned.bundleId ? results?.get(planned.bundleId) : undefined;

    const hasError = directResult
      ? Boolean(directResult.error) || directResult.success === false
      : bundleResult
      ? Boolean(bundleResult.error) || bundleResult.success === false
      : false;

    const errorMessage = directResult?.error ?? (hasError ? bundleResult?.error : undefined);
    const warningsList =
      planned.source.warnings.length > 0
        ? planned.source.warnings.map((w) => w.message)
        : undefined;

    // Emit one manifest entry per actual chunk part when runtime chunking produced multiple files
    if (!hasError && directResult?.chunkParts && directResult.chunkParts.length > 1) {
      const totalParts = directResult.chunkParts.length;
      for (const part of directResult.chunkParts) {
        const chunkEntry: ManifestFileEntry = {
          originalPath: planned.source.relativePath,
          originalName: planned.source.name,
          outputName: part.outputName,
          action: "chunk",
          wordCount: part.wordCount,
          outputSize: part.outputSize,
          partNumber: part.partNumber,
          totalParts,
        };
        if (warningsList) {
          chunkEntry.warnings = warningsList;
        }
        entries.push(chunkEntry);
      }
      continue;
    }

    const effectiveParts = directResult?.totalParts ?? planned.chunkCount;
    const entryWordCount = hasError
      ? 0
      : planned.action === "merge"
      ? (directResult?.wordCount ?? planned.source.wordCount)
      : (directResult?.wordCount ?? planned.source.wordCount);
    const entryOutputSize = hasError
      ? 0
      : planned.action === "merge"
      ? (directResult?.outputSize ?? 0)
      : (directResult?.outputSize ?? 0);

    const entry: ManifestFileEntry = {
      originalPath: planned.source.relativePath,
      originalName: planned.source.name,
      outputName: planned.outputName,
      action: hasError
        ? "fail"
        : effectiveParts && effectiveParts > 1 && planned.action !== "merge"
        ? "chunk"
        : planned.action,
      wordCount: entryWordCount,
      outputSize: entryOutputSize,
    };

    if (!hasError && effectiveParts && effectiveParts > 1 && planned.action !== "merge") {
      entry.totalParts = effectiveParts;
      entry.partNumber = 1;
    }

    if (planned.bundleId) {
      const bundle = bundleById.get(planned.bundleId);
      if (bundle) {
        entry.mergedFrom = bundle.files.map((f) => f.source.relativePath);
      }
    }

    if (warningsList) {
      entry.warnings = warningsList;
    }

    if (errorMessage) {
      entry.error = errorMessage;
    }

    entries.push(entry);
  }

  for (const skipped of plan.skipped) {
    entries.push({
      originalPath: skipped.source.relativePath,
      originalName: skipped.source.name,
      outputName: skipped.outputName,
      action: "fail",
      wordCount: 0,
      outputSize: 0,
      error: skipped.source.warnings[0]?.message || "Unsupported format",
    });
  }

  const settings: ManifestSettings = {
    pathSeparator: config.pathSeparator,
    pdfHandling: config.pdfHandling,
    ignorePatterns: [...config.ignorePatterns],
    softWarningThreshold: config.softWarningThreshold,
  };

  const summary = calculateManifestSummary(entries, duration, bundleOutputWordCounts);

  return {
    version: MANIFEST_VERSION,
    processedAt: processedAt.toISOString(),
    inputName: options.inputName,
    tier: config.tier,
    settings,
    files: entries,
    summary,
  };
}

/**
 * Calculate manifest summary from entries.
 * - Failed/skipped entries are counted under `failed` and NEVER inflate `totalOutputFiles`.
 * - Shared bundle output files are deduplicated so `totalWordCount` counts each emitted
 *   bundle ONCE instead of multiplying by the number of constituent files.
 * - Multi-part chunk entries sharing one `originalPath` count as 1 input file and N outputs.
 */
function calculateManifestSummary(
  entries: ManifestFileEntry[],
  duration: number,
  bundleOutputWordCounts?: ReadonlyMap<string, number>
): ManifestSummary {
  let totalInputFiles = 0;
  let totalOutputFiles = 0;
  let totalWordCount = 0;
  let passedThrough = 0;
  let converted = 0;
  let chunked = 0;
  let merged = 0;
  let ocrd = 0;
  let failed = 0;

  const seenInputs = new Set<string>();
  const outputNames = new Set<string>();
  const countedBundleOutputs = new Set<string>();
  const chunkEntryCounts = new Map<string, number>();

  for (const entry of entries) {
    if (entry.action === "chunk" && !entry.error) {
      chunkEntryCounts.set(
        entry.originalPath,
        (chunkEntryCounts.get(entry.originalPath) ?? 0) + 1
      );
    }
  }

  for (const entry of entries) {
    const isNewInput = !seenInputs.has(entry.originalPath);
    if (isNewInput) {
      seenInputs.add(entry.originalPath);
      totalInputFiles++;
    }

    if (entry.action === "fail" || entry.action === "skip" || entry.error) {
      if (isNewInput) {
        failed++;
      }
      continue;
    }

    const lowerOutput = entry.outputName.toLowerCase();
    const isNewOutput = !outputNames.has(lowerOutput);
    if (isNewOutput) {
      outputNames.add(lowerOutput);
      totalOutputFiles++;
    }

    if (entry.action === "merge") {
      if (bundleOutputWordCounts && bundleOutputWordCounts.has(lowerOutput)) {
        if (!countedBundleOutputs.has(lowerOutput)) {
          countedBundleOutputs.add(lowerOutput);
          totalWordCount += bundleOutputWordCounts.get(lowerOutput)!;
        }
      } else {
        totalWordCount += entry.wordCount;
      }
    } else {
      totalWordCount += entry.wordCount;
    }

    switch (entry.action) {
      case "keep":
        if (isNewInput) passedThrough++;
        break;
      case "convert":
        if (isNewInput) converted++;
        break;
      case "chunk":
        if (isNewInput) {
          chunked++;
          // Only extrapolate totalParts - 1 when plan-only manifest emitted a single summary entry
          if (
            entry.totalParts &&
            entry.totalParts > 1 &&
            (chunkEntryCounts.get(entry.originalPath) ?? 0) === 1
          ) {
            totalOutputFiles += entry.totalParts - 1;
          }
        }
        break;
      case "merge":
        if (isNewInput) merged++;
        break;
      case "ocr":
        if (isNewInput) ocrd++;
        break;
    }
  }

  return {
    totalInputFiles,
    totalOutputFiles,
    totalWordCount,
    passedThrough,
    converted,
    chunked,
    merged,
    ocrd,
    failed,
    processingDuration: duration,
  };
}

export function serializeManifest(manifest: FlatpackManifest): string {
  return JSON.stringify(manifest, null, 2);
}

export function parseManifest(json: string): FlatpackManifest {
  const parsed = JSON.parse(json) as FlatpackManifest;

  if (!parsed || typeof parsed !== "object" || !parsed.version) {
    throw new Error("Invalid manifest: missing version");
  }

  return parsed;
}

export function getFailedFiles(manifest: FlatpackManifest): ManifestFileEntry[] {
  return manifest.files.filter(
    (f) => f.action === "fail" || f.action === "skip" || Boolean(f.error)
  );
}

export function getStatistics(manifest: FlatpackManifest): {
  successRate: number;
  averageWordCount: number;
  compressionRatio: number;
} {
  const successful = manifest.files.filter(
    (f) => f.action !== "fail" && f.action !== "skip" && !f.error
  ).length;
  const total = manifest.files.length;

  return {
    successRate: total > 0 ? (successful / total) * 100 : 0,
    averageWordCount:
      total > 0 ? manifest.summary.totalWordCount / total : 0,
    compressionRatio:
      manifest.summary.totalInputFiles > 0
        ? manifest.summary.totalOutputFiles / manifest.summary.totalInputFiles
        : 1,
  };
}
