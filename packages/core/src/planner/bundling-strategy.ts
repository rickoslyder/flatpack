/**
 * Bundling strategy
 * Determines which files to bundle based on folder depth and size,
 * with deterministic ordering and strict capacity bounds.
 */

import type { AnalyzedFile } from "../types/index.js";
import { PROCESSING_LIMITS, WARNING_THRESHOLDS } from "../constants/index.js";
import { getDirectory, getPathDepth } from "../utils/index.js";

/**
 * A candidate folder for bundling
 */
export interface BundleCandidate {
  /** Folder path */
  path: string;
  /** Folder depth (0 = root) */
  depth: number;
  /** Files in this folder */
  files: AnalyzedFile[];
  /** Total word count */
  totalWords: number;
  /** Priority score (higher = bundle first) */
  priority: number;
}

/**
 * Result of bundling calculation
 */
export interface BundlingPlan {
  /** Folders to bundle */
  foldersToBundle: BundleCandidate[];
  /** Files that remain individual */
  individualFiles: AnalyzedFile[];
  /** Estimated output source count after bundling */
  estimatedSourceCount: number;
  /** Source reduction from bundling */
  sourceReduction: number;
}

/**
 * Calculate which folders to bundle deterministically.
 */
export function calculateBundles(
  files: AnalyzedFile[],
  targetSourceCount: number,
  options?: {
    maxWordsPerBundle?: number;
    minFilesForBundle?: number;
  }
): BundlingPlan {
  const maxWords =
    options?.maxWordsPerBundle !== undefined &&
    Number.isFinite(options.maxWordsPerBundle) &&
    options.maxWordsPerBundle > 0
      ? Math.floor(options.maxWordsPerBundle)
      : PROCESSING_LIMITS.CHUNK_THRESHOLD;
  const minFiles =
    options?.minFilesForBundle !== undefined &&
    Number.isFinite(options.minFilesForBundle) &&
    options.minFilesForBundle >= 2
      ? Math.floor(options.minFilesForBundle)
      : 2;
  const safeTarget = Math.max(1, Math.floor(targetSourceCount));

  // Deterministic sorted list of processable files
  const processableFiles = files
    .filter((f) => !f.isDirectory && f.tier !== "unsupported")
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  // Group files by directory
  const folders = groupByFolder(processableFiles);

  // Calculate priority for each folder
  const candidates: BundleCandidate[] = [];
  for (const [path, folderFiles] of folders) {
    const depth = path ? getPathDepth(`${path}/dummy`) : 0;
    const totalWords = folderFiles.reduce((sum, f) => sum + f.wordCount, 0);
    const priority = calculatePriority(depth, folderFiles.length, totalWords);

    candidates.push({
      path,
      depth,
      files: folderFiles,
      totalWords,
      priority,
    });
  }

  // Deterministic sort: highest priority first, then deepest first, then lexicographical path
  candidates.sort(
    (a, b) =>
      b.priority - a.priority ||
      b.depth - a.depth ||
      a.path.localeCompare(b.path)
  );

  const currentSourceCount = processableFiles.length;
  const reductionNeeded = currentSourceCount - safeTarget;

  if (reductionNeeded <= 0) {
    return {
      foldersToBundle: [],
      individualFiles: processableFiles,
      estimatedSourceCount: currentSourceCount,
      sourceReduction: 0,
    };
  }

  // Select folders to bundle until we reach target (splitting oversized/huge folders safely)
  const foldersToBundle: BundleCandidate[] = [];
  const bundledFilePaths = new Set<string>();
  let reduction = 0;

  for (const candidate of candidates) {
    if (candidate.files.length < minFiles) continue;

    // Split candidate into capacity-safe chunks respecting maxWords and MAX_FILES_PER_BUNDLE
    const chunks = splitCandidateToCapacity(candidate, maxWords, PROCESSING_LIMITS.MAX_FILES_PER_BUNDLE);
    for (const chunk of chunks) {
      if (chunk.files.length < minFiles) continue;

      foldersToBundle.push(chunk);
      for (const file of chunk.files) {
        bundledFilePaths.add(file.relativePath);
      }

      reduction += chunk.files.length - 1;
      if (reduction >= reductionNeeded) break;
    }

    if (reduction >= reductionNeeded) break;
  }

  // Pass 2: Deterministic cross-folder fallback bundling for single-file folders
  // (or remaining unbundled files) when per-folder bundling alone cannot satisfy safeTarget.
  if (reduction < reductionNeeded) {
    const remainingEligible = processableFiles
      .filter((f) => !bundledFilePaths.has(f.relativePath) && f.wordCount <= maxWords)
      .sort((a, b) => {
        const depthA = getPathDepth(a.relativePath);
        const depthB = getPathDepth(b.relativePath);
        if (depthB !== depthA) return depthB - depthA;
        return a.relativePath.localeCompare(b.relativePath);
      });

    let batch: AnalyzedFile[] = [];
    let batchWords = 0;
    let fallbackIdx = 0;

    const flushFallbackBatch = () => {
      if (batch.length < minFiles) {
        batch = [];
        batchWords = 0;
        return;
      }
      fallbackIdx++;
      const commonDir = findCommonDirectoryPrefix(batch);
      const bundlePath = commonDir
        ? `${commonDir}/combined_part${fallbackIdx}`
        : `combined_part${fallbackIdx}`;
      const depth = commonDir ? getPathDepth(`${commonDir}/dummy`) : 0;

      foldersToBundle.push({
        path: bundlePath,
        depth,
        files: batch,
        totalWords: batchWords,
        priority: 0,
      });
      for (const file of batch) {
        bundledFilePaths.add(file.relativePath);
      }
      reduction += batch.length - 1;
      batch = [];
      batchWords = 0;
    };

    for (const file of remainingEligible) {
      if (reduction >= reductionNeeded) break;
      const stillNeeded = reductionNeeded - reduction;
      const batchCap = Math.min(
        PROCESSING_LIMITS.MAX_FILES_PER_BUNDLE,
        Math.max(minFiles, stillNeeded + 1)
      );

      if (
        batch.length >= batchCap ||
        (batchWords + file.wordCount > maxWords && batch.length > 0)
      ) {
        flushFallbackBatch();
        if (reduction >= reductionNeeded) break;
      }

      batch.push(file);
      batchWords += file.wordCount;

      const updatedStillNeeded = reductionNeeded - reduction;
      const updatedBatchCap = Math.min(
        PROCESSING_LIMITS.MAX_FILES_PER_BUNDLE,
        Math.max(minFiles, updatedStillNeeded + 1)
      );
      if (batch.length >= updatedBatchCap) {
        flushFallbackBatch();
      }
    }

    if (reduction < reductionNeeded) {
      flushFallbackBatch();
    }
  }

  // Remaining files stay individual
  const individualFiles = processableFiles.filter(
    (f) => !bundledFilePaths.has(f.relativePath)
  );

  const estimatedSourceCount = individualFiles.length + foldersToBundle.length;

  return {
    foldersToBundle,
    individualFiles,
    estimatedSourceCount,
    sourceReduction: reduction,
  };
}

/**
 * Find the longest common directory prefix shared by all files in a batch.
 */
function findCommonDirectoryPrefix(files: AnalyzedFile[]): string {
  if (files.length === 0) return "";
  let prefixParts = getDirectory(files[0]!.relativePath).split("/").filter(Boolean);
  for (let i = 1; i < files.length && prefixParts.length > 0; i++) {
    const dirParts = getDirectory(files[i]!.relativePath).split("/").filter(Boolean);
    let commonLen = 0;
    while (
      commonLen < prefixParts.length &&
      commonLen < dirParts.length &&
      prefixParts[commonLen] === dirParts[commonLen]
    ) {
      commonLen++;
    }
    prefixParts = prefixParts.slice(0, commonLen);
  }
  return prefixParts.join("/");
}

/**
 * Split a single folder candidate into 1 or more capacity-bounded bundles.
 */
function splitCandidateToCapacity(
  candidate: BundleCandidate,
  maxWords: number,
  maxFiles: number
): BundleCandidate[] {
  if (candidate.totalWords <= maxWords && candidate.files.length <= maxFiles) {
    return [candidate];
  }

  const results: BundleCandidate[] = [];
  let batch: AnalyzedFile[] = [];
  let batchWords = 0;
  let partIdx = 0;

  for (const file of candidate.files) {
    // Do not pull single files that already exceed maxWords into a bundle; they should be chunked individually
    if (file.wordCount > maxWords) {
      continue;
    }

    if (
      batch.length >= maxFiles ||
      (batchWords + file.wordCount > maxWords && batch.length > 0)
    ) {
      if (batch.length >= 2) {
        partIdx++;
        results.push({
          path: candidate.path ? `${candidate.path}_part${partIdx}` : `root_part${partIdx}`,
          depth: candidate.depth,
          files: batch,
          totalWords: batchWords,
          priority: candidate.priority,
        });
      }
      batch = [];
      batchWords = 0;
    }

    batch.push(file);
    batchWords += file.wordCount;
  }

  if (batch.length >= 2) {
    partIdx++;
    results.push({
      path:
        partIdx === 1
          ? candidate.path
          : candidate.path
          ? `${candidate.path}_part${partIdx}`
          : `root_part${partIdx}`,
      depth: candidate.depth,
      files: batch,
      totalWords: batchWords,
      priority: candidate.priority,
    });
  }

  return results;
}

/**
 * Group files by parent directory (deterministic sorted directory keys).
 */
function groupByFolder(files: AnalyzedFile[]): Map<string, AnalyzedFile[]> {
  const groups = new Map<string, AnalyzedFile[]>();

  for (const file of files) {
    const dir = getDirectory(file.relativePath);
    const existing = groups.get(dir);

    if (existing) {
      existing.push(file);
    } else {
      groups.set(dir, [file]);
    }
  }

  return groups;
}

/**
 * Calculate bundling priority for a folder
 */
function calculatePriority(
  depth: number,
  fileCount: number,
  totalWords: number
): number {
  const depthScore = depth * 100;
  const fileScore = Math.min(fileCount, 20) * 10;
  const sizeScore = totalWords < 50000 ? 50 : totalWords < 100000 ? 30 : 10;

  return depthScore + fileScore + sizeScore;
}

/**
 * Optimize bundling plan by merging small sibling bundles deterministically
 * while strictly respecting maxWordsPerBundle, MAX_FILES_PER_BUNDLE, and unique paths.
 */
export function optimizeBundlingPlan(
  plan: BundlingPlan,
  maxWordsPerBundle: number
): BundlingPlan {
  const safeMaxWords =
    Number.isFinite(maxWordsPerBundle) && maxWordsPerBundle > 0
      ? Math.floor(maxWordsPerBundle)
      : PROCESSING_LIMITS.CHUNK_THRESHOLD;

  const optimizedBundles: BundleCandidate[] = [];
  const usedPaths = new Set<string>();

  // Group by parent folder deterministically
  const byParent = new Map<string, BundleCandidate[]>();
  for (const bundle of plan.foldersToBundle) {
    const parent = getDirectory(bundle.path);
    const existing = byParent.get(parent);
    if (existing) {
      existing.push(bundle);
    } else {
      byParent.set(parent, [bundle]);
    }
  }

  const sortedParents = Array.from(byParent.keys()).sort((a, b) => a.localeCompare(b));

  for (const parent of sortedParents) {
    const siblings = byParent
      .get(parent)!
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path));

    let current: BundleCandidate | null = null;
    let mergedCount = 0;
    let groupIndex = 0;

    const finalizeCurrent = () => {
      if (!current) return;
      if (mergedCount > 1) {
        groupIndex++;
        const basePath = parent || "root";
        let candidatePath = groupIndex === 1 ? basePath : `${basePath}_group${groupIndex}`;
        while (usedPaths.has(candidatePath.toLowerCase())) {
          groupIndex++;
          candidatePath = `${basePath}_group${groupIndex}`;
        }
        current.path = candidatePath;
      }
      usedPaths.add(current.path.toLowerCase());
      optimizedBundles.push(current);
    };

    for (const bundle of siblings) {
      if (!current) {
        current = { ...bundle, files: [...bundle.files] };
        mergedCount = 1;
        continue;
      }

      if (
        current.totalWords + bundle.totalWords <= safeMaxWords &&
        current.files.length + bundle.files.length <= PROCESSING_LIMITS.MAX_FILES_PER_BUNDLE
      ) {
        current.files.push(...bundle.files);
        current.totalWords += bundle.totalWords;
        mergedCount++;
      } else {
        finalizeCurrent();
        current = { ...bundle, files: [...bundle.files] };
        mergedCount = 1;
      }
    }

    finalizeCurrent();
  }

  // Recalculate metrics
  const bundledFilePaths = new Set<string>();
  for (const bundle of optimizedBundles) {
    for (const file of bundle.files) {
      bundledFilePaths.add(file.relativePath);
    }
  }

  const allFiles = [
    ...plan.individualFiles,
    ...plan.foldersToBundle.flatMap((b) => b.files),
  ];
  const individualFiles = allFiles.filter(
    (f) => !bundledFilePaths.has(f.relativePath)
  );

  const totalOriginalFiles =
    individualFiles.length +
    optimizedBundles.reduce((sum, b) => sum + b.files.length, 0);
  const estimatedSourceCount = individualFiles.length + optimizedBundles.length;

  return {
    foldersToBundle: optimizedBundles,
    individualFiles,
    estimatedSourceCount,
    sourceReduction: totalOriginalFiles - estimatedSourceCount,
  };
}

/**
 * Check if a bundling plan has deep nesting warnings
 */
export function hasDeepNestingWarning(plan: BundlingPlan): boolean {
  return plan.foldersToBundle.some(
    (b) => b.depth >= WARNING_THRESHOLDS.DEEP_NESTING_DEPTH
  );
}
