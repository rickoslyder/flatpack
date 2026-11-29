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
 * Result of processing a single file
 */
export interface FileResult {
  success: boolean;
  wordCount: number;
  outputSize: number;
  totalParts?: number;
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

  for (const planned of plan.files) {
    const result =
      results?.get(planned.source.relativePath) ??
      (planned.bundleId ? results?.get(planned.bundleId) : undefined);

    const hasError = Boolean(result?.error) || result?.success === false;
    const effectiveParts = result?.totalParts ?? planned.chunkCount;

    const entry: ManifestFileEntry = {
      originalPath: planned.source.relativePath,
      originalName: planned.source.name,
      outputName: planned.outputName,
      action: hasError
        ? "fail"
        : effectiveParts && effectiveParts > 1 && planned.action !== "merge"
        ? "chunk"
        : planned.action,
      wordCount: hasError ? 0 : (result?.wordCount ?? planned.source.wordCount),
      outputSize: hasError ? 0 : (result?.outputSize ?? 0),
    };

    if (!hasError && effectiveParts && effectiveParts > 1) {
      entry.totalParts = effectiveParts;
      entry.partNumber = 1;
    }

    if (planned.bundleId) {
      const bundle = plan.bundles.find((b) => b.id === planned.bundleId);
      if (bundle) {
        entry.mergedFrom = bundle.files.map((f) => f.source.relativePath);
      }
    }

    if (planned.source.warnings.length > 0) {
      entry.warnings = planned.source.warnings.map((w) => w.message);
    }

    if (result?.error) {
      entry.error = result.error;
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

  const summary = calculateManifestSummary(entries, duration);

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
 * Failed/skipped entries are counted under `failed` and NEVER inflate `totalOutputFiles`.
 */
function calculateManifestSummary(
  entries: ManifestFileEntry[],
  duration: number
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

  const outputNames = new Set<string>();

  for (const entry of entries) {
    totalInputFiles++;

    if (entry.action === "fail" || entry.action === "skip" || entry.error) {
      failed++;
      continue;
    }

    totalWordCount += entry.wordCount;

    const lowerOutput = entry.outputName.toLowerCase();
    if (!outputNames.has(lowerOutput)) {
      outputNames.add(lowerOutput);
      totalOutputFiles++;
    }

    switch (entry.action) {
      case "keep":
        passedThrough++;
        break;
      case "convert":
        converted++;
        break;
      case "chunk":
        chunked++;
        if (entry.totalParts && entry.totalParts > 1) {
          totalOutputFiles += entry.totalParts - 1;
        }
        break;
      case "merge":
        merged++;
        break;
      case "ocr":
        ocrd++;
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
