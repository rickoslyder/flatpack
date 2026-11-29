/**
 * Preview generator
 * Generates a deterministic, collision-free processing plan for user preview
 */

import type {
  AnalyzedFile,
  FlatpackConfig,
  ProcessingPlan,
  PlannedFile,
  Bundle,
  ProcessingSummary,
  PlanningWarning,
  FileAction,
} from "../types/index.js";
import { TIER_LIMITS, PROCESSING_LIMITS, OUTPUT_FILES } from "../constants/index.js";
import { FILE_TIER_DEFAULT_ACTION } from "../state/index.js";
import {
  flattenFilePath,
  generateBundleName,
  estimateChunkCount,
  isValidFilename,
} from "../processors/index.js";
import { analyzeTierFit } from "./tier-optimizer.js";
import { calculateBundles, optimizeBundlingPlan } from "./bundling-strategy.js";
import { resolveNamingCollisions } from "./naming-resolver.js";

/**
 * Options for plan generation
 */
export interface PlanOptions {
  /** Override tier analysis */
  forceBundling?: boolean;
  /** Custom output extension */
  outputExtension?: string;
}

const RESERVED_SYSTEM_OUTPUTS = new Set<string>([
  OUTPUT_FILES.MANIFEST,
  OUTPUT_FILES.MASTER_STRUCTURE,
]);

/**
 * Generate a complete, deterministic processing plan
 */
export function generateProcessingPlan(
  files: AnalyzedFile[],
  config: FlatpackConfig,
  options?: PlanOptions
): ProcessingPlan {
  const warnings: PlanningWarning[] = [];
  const outputExtension = options?.outputExtension ?? ".md";

  // Sort inputs deterministically
  const sortedInputs = [...files].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath)
  );

  // Analyze tier fit
  const tierAnalysis = analyzeTierFit(sortedInputs, config);

  // Add tier warnings
  for (const warning of tierAnalysis.warnings) {
    warnings.push({
      code: warning.code as PlanningWarning["code"],
      message: warning.message,
    });
  }

  const processableFiles = sortedInputs.filter(
    (f) => !f.isDirectory && f.tier !== "unsupported"
  );
  const unsupportedFiles = sortedInputs.filter(
    (f) => !f.isDirectory && f.tier === "unsupported"
  );

  // Determine bundling plan if needed (accounting for chunk expansion)
  let bundlingPlan = null;
  if (tierAnalysis.needsBundling || options?.forceBundling) {
    const chunkExpansion = tierAnalysis.oversizedFiles.reduce(
      (sum, f) => sum + Math.max(0, f.estimatedChunks - 1),
      0
    );
    const targetCount = Math.max(
      1,
      TIER_LIMITS[config.tier].maxSources - chunkExpansion
    );
    bundlingPlan = calculateBundles(processableFiles, targetCount, {
      maxWordsPerBundle: Math.min(
        PROCESSING_LIMITS.CHUNK_THRESHOLD,
        TIER_LIMITS[config.tier].maxWordsPerSource
      ),
    });
    bundlingPlan = optimizeBundlingPlan(
      bundlingPlan,
      Math.min(
        PROCESSING_LIMITS.CHUNK_THRESHOLD,
        TIER_LIMITS[config.tier].maxWordsPerSource
      )
    );
  }

  const plannedFiles: PlannedFile[] = [];
  const bundles: Bundle[] = [];
  const skipped: PlannedFile[] = [];

  // Track proposed output names for deterministic two-pass collision resolution
  const proposedNames = new Map<string, string>();

  const individualFiles = bundlingPlan
    ? bundlingPlan.individualFiles
    : processableFiles;

  for (const file of individualFiles) {
    const action = determineAction(file, config);
    const outputName = flattenFilePath(file.relativePath, {
      separator: config.pathSeparator,
      outputExtension,
    });

    proposedNames.set(file.relativePath, outputName);

    const effectiveMaxWords = Math.min(
      PROCESSING_LIMITS.CHUNK_THRESHOLD,
      TIER_LIMITS[config.tier].maxWordsPerSource
    );
    const chunkCount =
      action === "chunk"
        ? Math.max(
            estimateChunkCount(file.wordCount, effectiveMaxWords),
            file.tier === "passthrough" && file.size > PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK
              ? Math.max(2, Math.ceil(file.size / (PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK * 0.9)))
              : 1
          )
        : undefined;

    plannedFiles.push({
      source: file,
      action,
      outputName,
      outputPath: outputName,
      chunkCount,
      priority: calculatePriority(file, action),
    });
  }

  // Process bundles with unique deterministic IDs and separator-aware sanitized filenames
  if (bundlingPlan) {
    for (let i = 0; i < bundlingPlan.foldersToBundle.length; i++) {
      const bundleCandidate = bundlingPlan.foldersToBundle[i]!;
      const bundleId = `bundle-${i}-${bundleCandidate.path || "root"}`;
      const outputName = generateBundleName(bundleCandidate.path || "root", {
        separator: config.pathSeparator,
        outputExtension,
      });

      proposedNames.set(bundleId, outputName);

      const bundle: Bundle = {
        id: bundleId,
        outputName,
        files: [],
        totalWordCount: bundleCandidate.totalWords,
        folderPath: bundleCandidate.path,
        depth: bundleCandidate.depth,
      };

      for (const file of bundleCandidate.files) {
        const filePlan: PlannedFile = {
          source: file,
          action: "merge",
          outputName,
          outputPath: outputName,
          bundleId,
          priority: 0,
        };
        bundle.files.push(filePlan);
        plannedFiles.push(filePlan);
      }

      bundles.push(bundle);
    }
  }

  // Process unsupported files
  for (const file of unsupportedFiles) {
    const safeFailName = flattenFilePath(file.name, {
      separator: config.pathSeparator,
      outputExtension: file.extension ? `.${file.extension}` : "",
    });
    skipped.push({
      source: file,
      action: "fail",
      outputName: safeFailName,
      outputPath: `${OUTPUT_FILES.FAILURES_FOLDER}/${safeFailName}`,
      priority: 0,
    });
  }

  // Resolve naming collisions while protecting FLATPACK_MANIFEST.json & 00_MASTER_STRUCTURE.md
  const namingResult = resolveNamingCollisions(
    proposedNames,
    config.pathSeparator,
    RESERVED_SYSTEM_OUTPUTS
  );

  for (const planned of plannedFiles) {
    if (planned.action !== "merge") {
      const resolved = namingResult.nameMapping.get(planned.source.relativePath);
      if (resolved) {
        planned.outputName = resolved;
        planned.outputPath = resolved;
      }
    }
  }

  for (const bundle of bundles) {
    const resolved = namingResult.nameMapping.get(bundle.id);
    if (resolved) {
      bundle.outputName = resolved;
      for (const filePlan of bundle.files) {
        filePlan.outputName = resolved;
        filePlan.outputPath = resolved;
      }
    }
  }

  for (const collision of namingResult.collisions) {
    warnings.push({
      code: "naming_collision",
      message: `Resolved naming collision for "${collision.originalName}"`,
      affectedFiles: collision.collidingPaths,
    });
  }

  const summary = calculateSummary(plannedFiles, bundles, skipped, config);

  return {
    files: plannedFiles,
    bundles,
    skipped,
    summary,
    warnings,
    createdAt: new Date(),
  };
}

/**
 * Determine the action for a file using canonical FILE_TIER_DEFAULT_ACTION policy.
 */
function determineAction(file: AnalyzedFile, config: FlatpackConfig): FileAction {
  if (file.tier === "unsupported") {
    return FILE_TIER_DEFAULT_ACTION.unsupported;
  }

  if (file.requiresOcr || file.tier === "ocr") {
    return FILE_TIER_DEFAULT_ACTION.ocr;
  }

  const maxWords = Math.min(
    PROCESSING_LIMITS.CHUNK_THRESHOLD,
    TIER_LIMITS[config.tier].maxWordsPerSource
  );
  if (
    file.wordCount > maxWords ||
    (file.tier === "passthrough" && file.size > PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK)
  ) {
    return "chunk";
  }

  return FILE_TIER_DEFAULT_ACTION[file.tier];
}

/**
 * Calculate processing priority
 */
function calculatePriority(file: AnalyzedFile, action: FileAction): number {
  let priority = 50;

  if (action === "ocr") priority -= 20;
  if (file.wordCount > 100000) priority -= 10;

  const depth = file.relativePath.split("/").length - 1;
  priority += Math.max(0, 10 - depth);

  return priority;
}

/**
 * Calculate summary statistics
 */
function calculateSummary(
  files: PlannedFile[],
  bundles: Bundle[],
  skipped: PlannedFile[],
  config: FlatpackConfig
): ProcessingSummary {
  const byAction: Record<FileAction, number> = {
    keep: 0,
    convert: 0,
    chunk: 0,
    merge: 0,
    ocr: 0,
    skip: 0,
    fail: 0,
  };

  let totalWordCount = 0;
  let ocrFileCount = 0;
  let estimatedTotalTime = 0;

  for (const file of files) {
    byAction[file.action] = (byAction[file.action] || 0) + 1;
    totalWordCount += file.source.wordCount;

    if (file.action === "ocr") {
      ocrFileCount++;
      estimatedTotalTime += 30000;
    } else {
      estimatedTotalTime += 100;
    }
  }

  for (const _file of skipped) {
    byAction.fail++;
  }

  const individualOutputs = files.filter((f) => f.action !== "merge").length;
  const bundleOutputs = bundles.length;
  const chunkExpansion = files
    .filter((f) => f.action === "chunk")
    .reduce((sum, f) => sum + Math.max(0, (f.chunkCount || 1) - 1), 0);

  const totalOutputFiles = individualOutputs + bundleOutputs + chunkExpansion;

  const tierLimits = TIER_LIMITS[config.tier];
  const tierUsagePercent =
    tierLimits.maxSources > 0 ? (totalOutputFiles / tierLimits.maxSources) * 100 : 100;

  return {
    totalInputFiles: files.length + skipped.length,
    totalOutputFiles,
    totalWordCount,
    byAction,
    exceedsTierLimits: totalOutputFiles > tierLimits.maxSources,
    tierUsagePercent,
    ocrFileCount,
    estimatedTotalTime,
  };
}

/**
 * Validate a processing plan
 */
export function validatePlan(plan: ProcessingPlan): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (plan.files.length === 0) {
    errors.push("Processing plan has no files");
  }

  const outputNames = new Set<string>();
  const reservedLower = new Set(
    Array.from(RESERVED_SYSTEM_OUTPUTS, (n) => n.toLowerCase())
  );

  for (const file of plan.files) {
    if (file.action === "merge") continue;
    if (!isValidFilename(file.outputName)) {
      errors.push(`Invalid output filename: ${file.outputName}`);
    }
    const lower = file.outputName.toLowerCase();
    if (reservedLower.has(lower)) {
      errors.push(`Output name conflicts with system file: ${file.outputName}`);
    }
    if (outputNames.has(lower)) {
      errors.push(`Duplicate output name: ${file.outputName}`);
    }
    outputNames.add(lower);
  }

  for (const bundle of plan.bundles) {
    if (bundle.files.length === 0) {
      errors.push(`Empty bundle: ${bundle.id}`);
    }
    if (!isValidFilename(bundle.outputName)) {
      errors.push(`Invalid bundle filename: ${bundle.outputName}`);
    }
    const lower = bundle.outputName.toLowerCase();
    if (reservedLower.has(lower)) {
      errors.push(`Bundle name conflicts with system file: ${bundle.outputName}`);
    }
    if (outputNames.has(lower)) {
      errors.push(`Bundle name conflicts: ${bundle.outputName}`);
    }
    outputNames.add(lower);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
