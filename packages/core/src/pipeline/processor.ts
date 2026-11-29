/**
 * Main processing pipeline
 * Orchestrates all phases from scanning to output with:
 * - Canonical PipelineStage state-machine transition enforcement
 * - End-to-end AbortSignal propagation
 * - Fatal vs per-file recoverable error policy enforcement
 * - Full multi-part chunk emission & bundle emission
 * - Accurate manifest results & failure accounting
 */

import type {
  AnalyzedFile,
  FlatpackConfig,
  ProcessingPlan,
  ProcessingResults,
} from "../types/index.js";
import type { ScanResult, DirectoryScanner } from "../analyzer/index.js";
import type { OutputWriter, OutputConfig, FileResult, ChunkPartResult } from "../output/index.js";
import { analyzeFiles } from "../analyzer/index.js";
import { generateProcessingPlan, createChunkNamingScheme } from "../planner/index.js";
import { convert } from "../converters/index.js";
import {
  chunkContent,
  needsChunking,
  injectMetadata,
  generateChunkHeader,
} from "../processors/index.js";
import {
  generateManifest,
  serializeManifest,
  generateMasterStructure,
  generateFailuresReport,
  createFailedFileRecords,
  prepareOutputFiles,
} from "../output/index.js";
import {
  DEFAULT_CONFIG,
  OUTPUT_FILES,
  PATH_SEPARATORS,
  PROCESSING_LIMITS,
  TIER_LIMITS,
} from "../constants/index.js";
import {
  canTransitionPipelineStage,
  getErrorPolicy,
  type PipelineStage,
} from "../state/index.js";
import { countWords, utf8ByteLength } from "../utils/index.js";
import { normalizeError } from "./error-handler.js";

/**
 * Processing options
 */
export interface ProcessingOptions {
  /** Configuration */
  config?: Partial<FlatpackConfig>;
  /** Directory scanner implementation */
  scanner: DirectoryScanner;
  /** Output writer implementation */
  writer: OutputWriter;
  /** Output configuration */
  outputConfig: OutputConfig;
  /** Progress callbacks */
  onProgress?: ProcessingCallbacks;
  /** Abort signal */
  signal?: AbortSignal;
}

/**
 * Progress callbacks
 */
export interface ProcessingCallbacks {
  /** Called on canonical pipeline stage transitions */
  onStageChange?: (stage: PipelineStage) => void;
  /** Called during scanning */
  onScan?: (scanned: number, current: string) => void;
  /** Called during analysis */
  onAnalyze?: (analyzed: number, total: number, current: string) => void;
  /** Called when plan is ready */
  onPlanReady?: (plan: ProcessingPlan) => void;
  /** Called during processing */
  onProcess?: (processed: number, total: number, current: string) => void;
  /** Called on error */
  onError?: (error: Error, file?: string) => void;
  /** Called when complete */
  onComplete?: (results: ProcessingResults) => void;
}

/**
 * Processing phase (canonical PipelineStage)
 */
export type ProcessingPhase = PipelineStage;

/**
 * Processing state
 */
export interface ProcessingState {
  phase: ProcessingPhase;
  progress: number;
  total: number;
  currentFile?: string;
  error?: Error;
  plan?: ProcessingPlan;
  results?: ProcessingResults;
}

interface ProcessedFileOutput {
  parts: Array<{ content: string; wordCount: number; outputSize: number }>;
  totalWordCount: number;
  totalOutputSize: number;
}

/**
 * Process files from a directory or scan result
 */
export async function processFiles(
  input: string | ScanResult,
  options: ProcessingOptions
): Promise<ProcessingResults> {
  const config: FlatpackConfig = { ...DEFAULT_CONFIG, ...options.config };
  const startTime = new Date();
  const processedContents = new Map<string, string>();
  const chunkedOutputs = new Map<string, Array<{ outputPath: string; content: string }>>();
  const fileResults = new Map<string, FileResult>();
  const errors = new Map<string, string>();

  let currentStage: PipelineStage = "idle";
  const transition = (next: PipelineStage): void => {
    if (!canTransitionPipelineStage(currentStage, next)) {
      throw new Error(`Illegal pipeline stage transition: ${currentStage} -> ${next}`);
    }
    currentStage = next;
    options.onProgress?.onStageChange?.(next);
  };

  const checkAbort = (): void => {
    if (options.signal?.aborted) {
      if (canTransitionPipelineStage(currentStage, "cancelled")) {
        transition("cancelled");
      }
      throw new Error("Processing aborted");
    }
  };

  try {
    checkAbort();

    // Phase 1: Scan (if input is a path)
    let scanResult: ScanResult;
    if (typeof input === "string") {
      transition("scanning");
      options.onProgress?.onScan?.(0, "Starting scan...");
      scanResult = await options.scanner.scan(input, {
        ignorePatterns: config.ignorePatterns,
        onProgress: options.onProgress?.onScan,
        signal: options.signal,
      });
    } else {
      scanResult = input;
    }

    checkAbort();

    // Phase 2: Analyze
    transition("analyzing");
    const analyzedFiles = await analyzeFiles(scanResult.files, {
      config,
      allFiles: scanResult.files,
      readFile: (path) => options.scanner.readFile(path),
      deepAnalysis: true,
      onProgress: options.onProgress?.onAnalyze,
      signal: options.signal,
    });

    checkAbort();

    // Phase 3: Plan
    transition("planning");
    const plan = generateProcessingPlan(analyzedFiles, config);
    options.onProgress?.onPlanReady?.(plan);

    checkAbort();

    // Reserve all planned output names + system files for collision-free chunk naming
    const usedOutputNames = new Set<string>([
      OUTPUT_FILES.MANIFEST.toLowerCase(),
      OUTPUT_FILES.MASTER_STRUCTURE.toLowerCase(),
    ]);
    for (const planned of plan.files) {
      if (planned.action !== "fail" && planned.action !== "skip") {
        usedOutputNames.add(planned.outputName.toLowerCase());
      }
    }
    for (const bundle of plan.bundles) {
      usedOutputNames.add(bundle.outputName.toLowerCase());
    }

    // Phase 4: Process individual files and bundles
    transition("processing");
    const individualTasks = plan.files.filter(
      (f) => f.action !== "fail" && f.action !== "skip" && f.action !== "merge"
    );
    const total = individualTasks.length + plan.bundles.length;
    let processed = 0;

    for (const planned of individualTasks) {
      checkAbort();

      try {
        const output = await processSingleFile(planned.source, config, options.scanner);

        if (output.parts.length === 1) {
          const single = output.parts[0]!;
          processedContents.set(planned.source.relativePath, single.content);
          fileResults.set(planned.source.relativePath, {
            success: true,
            wordCount: output.totalWordCount,
            outputSize: output.totalOutputSize,
            totalParts: 1,
          });
        } else {
          // Emit all chunk parts with unique collision-free filenames
          const partNames = createChunkNamingScheme(
            planned.outputName,
            output.parts.length,
            usedOutputNames,
            PATH_SEPARATORS[config.pathSeparator]
          );
          const partEntries: Array<{ outputPath: string; content: string }> = [];
          const chunkPartsMeta: ChunkPartResult[] = [];
          for (let i = 0; i < output.parts.length; i++) {
            const part = output.parts[i]!;
            const partName = partNames[i]!;
            const prevName = i > 0 ? partNames[i - 1] : undefined;
            const nextName = i < partNames.length - 1 ? partNames[i + 1] : undefined;
            const navHeader = generateChunkHeader(i + 1, output.parts.length, prevName, nextName);
            const fullPart = injectMetadata(`${navHeader}${part.content}`, {
              originalPath: planned.source.relativePath,
              originalName: planned.source.name,
              action: "chunk",
              partNumber: i + 1,
              totalParts: output.parts.length,
              relatedFiles: planned.source.relatedFiles,
              wordCount: part.wordCount,
              processedAt: new Date(),
            });
            usedOutputNames.add(partName.toLowerCase());
            partEntries.push({ outputPath: partName, content: fullPart });
            chunkPartsMeta.push({
              outputName: partName,
              wordCount: part.wordCount,
              outputSize: utf8ByteLength(fullPart),
              partNumber: i + 1,
            });
          }
          chunkedOutputs.set(planned.source.relativePath, partEntries);
          fileResults.set(planned.source.relativePath, {
            success: true,
            wordCount: output.totalWordCount,
            outputSize: chunkPartsMeta.reduce((sum, p) => sum + p.outputSize, 0),
            totalParts: output.parts.length,
            chunkParts: chunkPartsMeta,
          });
        }
      } catch (error) {
        const normalized = normalizeError(error, planned.source.relativePath);
        if (getErrorPolicy(normalized.code).fatal) {
          throw error;
        }
        const message = normalized.message || "Unknown error";
        errors.set(planned.source.relativePath, message);
        fileResults.set(planned.source.relativePath, {
          success: false,
          wordCount: 0,
          outputSize: 0,
          error: message,
        });
        options.onProgress?.onError?.(
          error instanceof Error ? error : new Error(message),
          planned.source.relativePath
        );
      }

      processed++;
      options.onProgress?.onProcess?.(processed, total, planned.source.relativePath);
    }

    // Process bundles
    for (const bundle of plan.bundles) {
      checkAbort();

      try {
        const bundleOutcome = await processBundleFiles(
          bundle.files.map((f) => f.source),
          config,
          options.scanner,
          options.signal
        );

        // Record per-file results and propagate any per-file errors into errors/onError
        for (const [relPath, res] of bundleOutcome.perFileResults) {
          fileResults.set(relPath, res);
        }
        for (const [relPath, errMsg] of bundleOutcome.perFileErrors) {
          errors.set(relPath, errMsg);
          options.onProgress?.onError?.(new Error(errMsg), relPath);
        }

        if (bundleOutcome.succeededCount > 0) {
          processedContents.set(bundle.id, bundleOutcome.content);
          fileResults.set(bundle.id, {
            success: true,
            wordCount: bundleOutcome.bundleWordCount,
            outputSize: bundleOutcome.bundleOutputSize,
          });
        } else {
          const fallbackMsg =
            bundleOutcome.perFileErrors.values().next().value ||
            "All files in bundle failed processing";
          fileResults.set(bundle.id, {
            success: false,
            wordCount: 0,
            outputSize: 0,
            error: fallbackMsg,
          });
        }
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        const normalized = normalizeError(error, bundle.outputName);
        if (getErrorPolicy(normalized.code).fatal) {
          throw error;
        }
        const message = normalized.message || "Unknown error";
        errors.set(bundle.id, message);
        fileResults.set(bundle.id, {
          success: false,
          wordCount: 0,
          outputSize: 0,
          error: message,
        });
        options.onProgress?.onError?.(
          error instanceof Error ? error : new Error(message),
          bundle.outputName
        );
      }

      processed++;
      options.onProgress?.onProcess?.(processed, total, bundle.outputName);
    }

    checkAbort();

    // Phase 5: Generate outputs & write
    transition("writing");
    const failures = createFailedFileRecords(plan, errors);
    const manifest = generateManifest(
      plan,
      config,
      {
        inputName: typeof input === "string" ? input : scanResult.root,
        startTime,
        endTime: new Date(),
      },
      fileResults
    );
    const manifestJson = serializeManifest(manifest);
    const structureContent = generateMasterStructure(plan, config, manifest);
    const failuresReport = generateFailuresReport(failures, plan);

    const outputFiles = prepareOutputFiles(
      plan,
      config,
      processedContents,
      failures,
      manifestJson,
      structureContent,
      failuresReport,
      chunkedOutputs
    );

    checkAbort();

    await options.writer.writeAll(
      outputFiles,
      options.outputConfig,
      options.onProgress?.onProcess,
      options.signal
    );

    checkAbort();

    transition("complete");

    const results: ProcessingResults = {
      success: errors.size === 0,
      outputPath: options.outputConfig.outputPath,
      manifest,
      failures,
      duration: Date.now() - startTime.getTime(),
    };

    options.onProgress?.onComplete?.(results);

    return results;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (options.signal?.aborted) {
      if (canTransitionPipelineStage(currentStage, "cancelled")) {
        transition("cancelled");
      }
      // Clean user-initiated cancellation does NOT invoke onError
    } else {
      if (canTransitionPipelineStage(currentStage, "error")) {
        transition("error");
      }
      options.onProgress?.onError?.(err);
    }
    throw err;
  }
}

/**
 * Process a single file into 1 or more bounded Markdown parts.
 */
async function processSingleFile(
  file: AnalyzedFile,
  config: FlatpackConfig,
  scanner: DirectoryScanner
): Promise<ProcessedFileOutput> {
  const rawContent = await scanner.readFile(file.path);

  const result = await convert(rawContent, file.name, {
    preserveFormatting: true,
  });

  if (!result.success) {
    throw new Error(result.error || "Conversion failed");
  }

  const maxWords = Math.min(
    PROCESSING_LIMITS.CHUNK_THRESHOLD,
    TIER_LIMITS[config.tier].maxWordsPerSource
  );

  if (needsChunking(result.content, maxWords)) {
    const chunked = chunkContent(result.content, { maxWords });
    const parts = chunked.chunks.map((chunk) => ({
      content: chunk.content,
      wordCount: chunk.wordCount,
      outputSize: utf8ByteLength(chunk.content),
    }));
    const totalWordCount = parts.reduce((sum, p) => sum + p.wordCount, 0);
    const totalOutputSize = parts.reduce((sum, p) => sum + p.outputSize, 0);
    return { parts, totalWordCount, totalOutputSize };
  }

  const withMeta = injectMetadata(result.content, {
    originalPath: file.relativePath,
    originalName: file.name,
    action: file.tier === "passthrough" ? "keep" : "convert",
    relatedFiles: file.relatedFiles,
    wordCount: result.wordCount,
    processedAt: new Date(),
  });
  const outputSize = utf8ByteLength(withMeta);

  return {
    parts: [{ content: withMeta, wordCount: result.wordCount, outputSize }],
    totalWordCount: result.wordCount,
    totalOutputSize: outputSize,
  };
}

interface BundleProcessOutcome {
  content: string;
  bundleWordCount: number;
  bundleOutputSize: number;
  succeededCount: number;
  perFileResults: Map<string, FileResult>;
  perFileErrors: Map<string, string>;
}

/**
 * Process bundle files into merged content while tracking per-file results and errors.
 */
async function processBundleFiles(
  files: AnalyzedFile[],
  config: FlatpackConfig,
  scanner: DirectoryScanner,
  signal?: AbortSignal
): Promise<BundleProcessOutcome> {
  const parts: string[] = [];
  const perFileResults = new Map<string, FileResult>();
  const perFileErrors = new Map<string, string>();
  let succeededCount = 0;
  const total = files.length;

  parts.push("# Bundled Files\n");
  parts.push(`This file contains ${total} merged files.\n`);
  parts.push("---\n");

  for (let i = 0; i < files.length; i++) {
    if (signal?.aborted) {
      throw new Error("Processing aborted");
    }

    const file = files[i]!;
    parts.push(`\n## File ${i + 1}/${total}: ${file.relativePath}\n\n`);

    try {
      const processed = await processSingleFile(file, config, scanner);
      parts.push(processed.parts.map((p) => p.content).join("\n\n"));
      perFileResults.set(file.relativePath, {
        success: true,
        wordCount: processed.totalWordCount,
        outputSize: processed.totalOutputSize,
        totalParts: processed.parts.length,
      });
      succeededCount++;
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      const normalized = normalizeError(error, file.relativePath);
      if (getErrorPolicy(normalized.code).fatal) {
        throw error;
      }
      const message = normalized.message || "Unknown error";
      perFileErrors.set(file.relativePath, message);
      perFileResults.set(file.relativePath, {
        success: false,
        wordCount: 0,
        outputSize: 0,
        error: message,
      });
      parts.push(`*Error processing file: ${message}*\n`);
    }
  }

  const content = parts.join("\n");
  return {
    content,
    bundleWordCount: countWords(content),
    bundleOutputSize: utf8ByteLength(content),
    succeededCount,
    perFileResults,
    perFileErrors,
  };
}

/**
 * Validate processing options
 */
export function validateOptions(options: ProcessingOptions): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (!options.scanner) {
    errors.push("Scanner is required");
  }

  if (!options.writer) {
    errors.push("Writer is required");
  }

  if (!options.outputConfig?.outputPath) {
    errors.push("Output path is required");
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
