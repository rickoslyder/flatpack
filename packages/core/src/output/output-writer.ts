/**
 * Output writer interface and pure output preparation helpers.
 * Enforces safe relative paths, bundle/chunk emission, and case-insensitive uniqueness.
 */

import type {
  ProcessingPlan,
  FlatpackConfig,
  FailedFile,
} from "../types/index.js";
import { OUTPUT_FILES } from "../constants/index.js";
import { assertSafeRelativePath, hasUnsafeControlChars, utf8ByteLength } from "../utils/index.js";

/**
 * Configuration for output writing
 */
export interface OutputConfig {
  /** Output directory path */
  outputPath: string;
  /** Whether to create ZIP instead of folder */
  createZip?: boolean;
  /** Whether to include manifest */
  includeManifest?: boolean;
  /** Whether to include structure file */
  includeStructure?: boolean;
  /** Whether to copy failed files */
  copyFailures?: boolean;
}

/**
 * File to write
 */
export interface OutputFile {
  /** Relative path in output */
  path: string;
  /** File content */
  content: string | Uint8Array;
  /** Whether content is binary */
  isBinary?: boolean;
}

/**
 * Progress callback
 */
export type OutputProgress = (
  written: number,
  total: number,
  currentFile: string
) => void;

/**
 * Abstract output writer interface - implemented by platform adapters
 */
export interface OutputWriter {
  writeAll(
    files: OutputFile[],
    config: OutputConfig,
    onProgress?: OutputProgress,
    signal?: AbortSignal
  ): Promise<void>;

  writeFile(
    path: string,
    content: string | Uint8Array,
    outputPath: string
  ): Promise<void>;

  createDirectory(path: string): Promise<void>;

  copyFile(sourcePath: string, destPath: string): Promise<void>;

  createZip?(files: OutputFile[], outputPath: string): Promise<Uint8Array>;

  exists(path: string): Promise<boolean>;
}

/**
 * Prepare validated, collision-free output files from processing results
 * (including individual files, chunked parts, merged bundles, manifest, structure, and failure report).
 */
export function prepareOutputFiles(
  plan: ProcessingPlan,
  _config: FlatpackConfig,
  processedContents: Map<string, string>,
  failures: FailedFile[],
  manifestJson: string,
  structureContent: string,
  failuresReport: string,
  chunkedOutputs?: Map<string, Array<{ outputPath: string; content: string }>>
): OutputFile[] {
  const files: OutputFile[] = [];
  const emittedLowerPaths = new Set<string>();

  const pushUniqueOutput = (rawPath: string, content: string): void => {
    const safePath = assertSafeRelativePath(rawPath, "output path");
    const lower = safePath.toLowerCase();
    if (emittedLowerPaths.has(lower)) {
      return;
    }
    emittedLowerPaths.add(lower);
    files.push({
      path: safePath,
      content,
      isBinary: false,
    });
  };

  // Add individual and chunked files
  for (const planned of plan.files) {
    if (planned.action === "fail" || planned.action === "skip" || planned.action === "merge") {
      continue;
    }

    const chunks = chunkedOutputs?.get(planned.source.relativePath);
    if (chunks && chunks.length > 0) {
      for (const chunk of chunks) {
        pushUniqueOutput(chunk.outputPath, chunk.content);
      }
      continue;
    }

    const content = processedContents.get(planned.source.relativePath);
    if (content !== undefined) {
      pushUniqueOutput(planned.outputPath, content);
    }
  }

  // Add bundle outputs (fixing dropped bundles bug!)
  for (const bundle of plan.bundles) {
    const bundleContent = processedContents.get(bundle.id);
    if (bundleContent !== undefined) {
      pushUniqueOutput(bundle.outputName, bundleContent);
    }
  }

  // Add manifest
  pushUniqueOutput(OUTPUT_FILES.MANIFEST, manifestJson);

  // Add structure file
  pushUniqueOutput(OUTPUT_FILES.MASTER_STRUCTURE, structureContent);

  // Add failures report if there are failures
  if (failures.length > 0) {
    pushUniqueOutput(
      `${OUTPUT_FILES.FAILURES_FOLDER}/${OUTPUT_FILES.FAILURES_REPORT}`,
      failuresReport
    );
  }

  return files;
}

/**
 * Get output file names that will be created
 */
export function getOutputFileNames(
  plan: ProcessingPlan,
  includeManifest: boolean = true,
  includeStructure: boolean = true
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  const addUnique = (name: string) => {
    const lower = name.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      names.push(name);
    }
  };

  for (const planned of plan.files) {
    if (planned.action === "fail" || planned.action === "skip" || planned.action === "merge") {
      continue;
    }
    addUnique(planned.outputPath);
  }

  for (const bundle of plan.bundles) {
    addUnique(bundle.outputName);
  }

  if (includeManifest) {
    addUnique(OUTPUT_FILES.MANIFEST);
  }
  if (includeStructure) {
    addUnique(OUTPUT_FILES.MASTER_STRUCTURE);
  }

  if (plan.skipped.length > 0) {
    addUnique(`${OUTPUT_FILES.FAILURES_FOLDER}/${OUTPUT_FILES.FAILURES_REPORT}`);
    for (const skipped of plan.skipped) {
      addUnique(`${OUTPUT_FILES.FAILURES_FOLDER}/${skipped.outputName}`);
    }
  }

  return names;
}

/**
 * Validate output configuration
 */
export function validateOutputConfig(config: OutputConfig): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (!config.outputPath || config.outputPath.trim().length === 0) {
    errors.push("Output path is required");
  } else {
    if (hasUnsafeControlChars(config.outputPath)) {
      errors.push("Output path cannot contain control or NUL characters");
    }
    const segments = config.outputPath.replace(/\\/g, "/").split("/");
    if (segments.includes("..")) {
      errors.push("Output path cannot contain '..'");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Estimate output size in bytes (accurate UTF-8 byte count for strings).
 */
export function estimateOutputSize(files: OutputFile[]): number {
  let total = 0;

  for (const file of files) {
    if (typeof file.content === "string") {
      total += utf8ByteLength(file.content);
    } else {
      total += file.content.byteLength;
    }
  }

  return total;
}
