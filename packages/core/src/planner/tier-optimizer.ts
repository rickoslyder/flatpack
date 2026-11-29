/**
 * Tier optimizer
 * Analyzes whether content fits within canonical NotebookLM tier limits
 */

import type { AnalyzedFile, FlatpackConfig, NotebookTier, TierLimits } from "../types/index.js";
import { PROCESSING_LIMITS, TIER_LIMITS, WARNING_THRESHOLDS } from "../constants/index.js";
import { estimateChunkCount } from "../processors/index.js";

/**
 * Result of tier analysis
 */
export interface TierAnalysis {
  /** Current tier */
  tier: NotebookTier;
  /** Tier limits */
  limits: TierLimits;
  /** Whether content fits in tier */
  fitsInTier: boolean;
  /** Estimated output source count */
  estimatedSourceCount: number;
  /** Percentage of tier source limit used */
  sourceUsagePercent: number;
  /** Total estimated word count */
  totalWordCount: number;
  /** Files that exceed word limit */
  oversizedFiles: OversizedFile[];
  /** Whether bundling is recommended */
  needsBundling: boolean;
  /** Warnings */
  warnings: TierWarning[];
}

/**
 * A file that exceeds word limit
 */
export interface OversizedFile {
  path: string;
  wordCount: number;
  estimatedChunks: number;
}

/**
 * Warning from tier analysis
 */
export interface TierWarning {
  code: string;
  message: string;
  severity: "info" | "warning" | "error";
}

/**
 * Analyze content against tier limits deterministically.
 */
export function analyzeTierFit(
  files: AnalyzedFile[],
  config: FlatpackConfig
): TierAnalysis {
  const tier = config.tier;
  const limits = TIER_LIMITS[tier];
  const warnings: TierWarning[] = [];

  // Processable files sorted deterministically
  const processableFiles = files
    .filter((f) => !f.isDirectory && f.tier !== "unsupported")
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  let totalWordCount = 0;
  const oversizedFiles: OversizedFile[] = [];
  let additionalSourcesFromChunking = 0;

  const effectiveMaxWords = Math.min(
    PROCESSING_LIMITS.CHUNK_THRESHOLD,
    limits.maxWordsPerSource
  );

  for (const file of processableFiles) {
    totalWordCount += file.wordCount;

    const exceedsWords = file.wordCount > effectiveMaxWords;
    const exceedsChars =
      file.tier === "passthrough" && file.size > PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK;

    if (exceedsWords || exceedsChars) {
      const wordChunks = exceedsWords
        ? estimateChunkCount(file.wordCount, effectiveMaxWords)
        : 1;
      const charChunks = exceedsChars
        ? Math.max(2, Math.ceil(file.size / (PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK * 0.9)))
        : 1;
      const chunks = Math.max(wordChunks, charChunks);
      oversizedFiles.push({
        path: file.relativePath,
        wordCount: file.wordCount,
        estimatedChunks: chunks,
      });
      additionalSourcesFromChunking += Math.max(0, chunks - 1);
    }
  }

  const baseSourceCount = processableFiles.length;
  const estimatedSourceCount = baseSourceCount + additionalSourcesFromChunking;

  const sourceUsagePercent =
    limits.maxSources > 0 ? (estimatedSourceCount / limits.maxSources) * 100 : 100;
  const fitsInTier = estimatedSourceCount <= limits.maxSources;
  const needsBundling = estimatedSourceCount > limits.maxSources;

  if (oversizedFiles.length > 0) {
    warnings.push({
      code: "oversized_files",
      message: `${oversizedFiles.length} file(s) exceed the word limit and will be chunked`,
      severity: "warning",
    });
  }

  if (sourceUsagePercent >= WARNING_THRESHOLDS.TIER_USAGE_CRITICAL * 100) {
    warnings.push({
      code: "near_source_limit",
      message: `Output will use ${Math.round(sourceUsagePercent)}% of ${tier} tier source limit`,
      severity: "error",
    });
  } else if (sourceUsagePercent >= WARNING_THRESHOLDS.TIER_USAGE_WARNING * 100) {
    warnings.push({
      code: "approaching_source_limit",
      message: `Output will use ${Math.round(sourceUsagePercent)}% of ${tier} tier source limit`,
      severity: "warning",
    });
  }

  if (needsBundling) {
    const excess = estimatedSourceCount - limits.maxSources;
    warnings.push({
      code: "bundling_required",
      message: `${excess} excess sources will require bundling to fit within ${tier} tier limit`,
      severity: "warning",
    });
  }

  const ocrFiles = processableFiles.filter((f) => f.requiresOcr);
  if (ocrFiles.length >= WARNING_THRESHOLDS.OCR_FILES_WARNING) {
    warnings.push({
      code: "many_ocr_files",
      message: `${ocrFiles.length} files require OCR, which may be slow`,
      severity: "info",
    });
  }

  return {
    tier,
    limits,
    fitsInTier,
    estimatedSourceCount,
    sourceUsagePercent,
    totalWordCount,
    oversizedFiles,
    needsBundling,
    warnings,
  };
}

/**
 * Recommend a tier based on content
 */
export function recommendTier(files: AnalyzedFile[]): {
  recommended: NotebookTier;
  reason: string;
} {
  const processableFiles = files.filter(
    (f) => !f.isDirectory && f.tier !== "unsupported"
  );

  const count = processableFiles.length;

  if (count <= TIER_LIMITS.free.maxSources) {
    return {
      recommended: "free",
      reason: `${count} sources fits within free tier limit of ${TIER_LIMITS.free.maxSources}`,
    };
  }

  if (count <= TIER_LIMITS.pro.maxSources) {
    return {
      recommended: "pro",
      reason: `${count} sources requires pro tier (free limit is ${TIER_LIMITS.free.maxSources})`,
    };
  }

  return {
    recommended: "pro",
    reason: `${count} sources exceeds even pro tier limit; bundling will be required`,
  };
}

/**
 * Calculate how many files need to be bundled
 */
export function calculateBundlingNeed(
  currentSourceCount: number,
  tier: NotebookTier
): {
  needsBundling: boolean;
  excessSources: number;
  targetReduction: number;
} {
  const limit = TIER_LIMITS[tier].maxSources;

  if (currentSourceCount <= limit) {
    return {
      needsBundling: false,
      excessSources: 0,
      targetReduction: 0,
    };
  }

  const excessSources = currentSourceCount - limit;
  const targetReduction = Math.ceil(excessSources * 1.1);

  return {
    needsBundling: true,
    excessSources,
    targetReduction,
  };
}
