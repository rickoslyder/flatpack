/**
 * Canonical single-owner state machines and policy tables for Flatpack.
 *
 * Pure Layer-0 module: zero I/O, zero DOM, zero runtime imports.
 * Every table and constant exported here is LIVE-CONSUMED by runtime code
 * and exported directly to Lean 4 for formal verification (zero shadow copies).
 */

import type {
  ErrorAction,
  ErrorSeverity,
  FileAction,
  FileTier,
  FlatpackErrorCode,
  NotebookTier,
  TierLimits,
} from "../types/index.js";

// ============================================================================
// 1. UI / Application Session Lifecycle State Machine
// ============================================================================

export type SessionPhase =
  | "input"
  | "scanning"
  | "preview"
  | "processing"
  | "results"
  | "cancelled"
  | "failed";

export const SESSION_PHASES: readonly SessionPhase[] = [
  "input",
  "scanning",
  "preview",
  "processing",
  "results",
  "cancelled",
  "failed",
] as const;

export const SESSION_ACTIVE_PHASES: readonly SessionPhase[] = [
  "scanning",
  "processing",
] as const;

export const SESSION_TERMINAL_PHASES: readonly SessionPhase[] = [
  "results",
  "cancelled",
  "failed",
] as const;

export const SESSION_PHASE_TRANSITIONS: Readonly<
  Record<SessionPhase, readonly SessionPhase[]>
> = {
  input: ["scanning"],
  scanning: ["preview", "cancelled", "failed", "input"],
  preview: ["processing", "scanning", "input", "cancelled"],
  processing: ["results", "cancelled", "failed"],
  results: ["input", "scanning"],
  cancelled: ["input", "preview", "processing", "scanning"],
  failed: ["input", "preview", "processing", "scanning"],
} as const;

export function canTransitionSessionPhase(
  from: SessionPhase,
  to: SessionPhase
): boolean {
  if (!Object.prototype.hasOwnProperty.call(SESSION_PHASE_TRANSITIONS, from)) {
    return false;
  }
  return SESSION_PHASE_TRANSITIONS[from].includes(to);
}

export function isSessionPhaseActive(phase: SessionPhase): boolean {
  return SESSION_ACTIVE_PHASES.includes(phase);
}

export function isSessionPhaseTerminal(phase: SessionPhase): boolean {
  return SESSION_TERMINAL_PHASES.includes(phase);
}

// ============================================================================
// 2. Processing Pipeline Execution Stage State Machine
// ============================================================================

export type PipelineStage =
  | "idle"
  | "scanning"
  | "analyzing"
  | "planning"
  | "processing"
  | "writing"
  | "complete"
  | "error"
  | "cancelled";

export const PIPELINE_STAGES: readonly PipelineStage[] = [
  "idle",
  "scanning",
  "analyzing",
  "planning",
  "processing",
  "writing",
  "complete",
  "error",
  "cancelled",
] as const;

export const PIPELINE_ACTIVE_STAGES: readonly PipelineStage[] = [
  "scanning",
  "analyzing",
  "planning",
  "processing",
  "writing",
] as const;

export const PIPELINE_TERMINAL_STAGES: readonly PipelineStage[] = [
  "complete",
  "error",
  "cancelled",
] as const;

/**
 * Monotonic forward-only DAG for active execution stages, with explicit
 * error/cancellation escape hatches and terminal isolation (no resurrection
 * without resetting to idle or starting a new scan).
 */
export const PIPELINE_STAGE_TRANSITIONS: Readonly<
  Record<PipelineStage, readonly PipelineStage[]>
> = {
  idle: ["scanning", "analyzing", "processing", "cancelled"],
  scanning: [
    "analyzing",
    "planning",
    "processing",
    "writing",
    "complete",
    "error",
    "cancelled",
  ],
  analyzing: ["planning", "processing", "writing", "complete", "error", "cancelled"],
  planning: ["processing", "writing", "complete", "error", "cancelled"],
  processing: ["writing", "complete", "error", "cancelled"],
  writing: ["complete", "error", "cancelled"],
  complete: ["idle", "scanning"],
  error: ["idle", "scanning"],
  cancelled: ["idle", "scanning"],
} as const;

export function canTransitionPipelineStage(
  from: PipelineStage,
  to: PipelineStage
): boolean {
  if (!Object.prototype.hasOwnProperty.call(PIPELINE_STAGE_TRANSITIONS, from)) {
    return false;
  }
  return PIPELINE_STAGE_TRANSITIONS[from].includes(to);
}

export function isPipelineStageActive(stage: PipelineStage): boolean {
  return PIPELINE_ACTIVE_STAGES.includes(stage);
}

export function isPipelineStageTerminal(stage: PipelineStage): boolean {
  return PIPELINE_TERMINAL_STAGES.includes(stage);
}

// ============================================================================
// 3. Monotonic Run / Session Generation Guard
// ============================================================================

export interface MonotonicGenerationGuard {
  /** Current monotonic generation number */
  current(): number;
  /** Advance generation (invalidates all previous tokens) and return new generation */
  next(): number;
  /** True iff `token` matches the active generation */
  isCurrent(token: number): boolean;
}

export function createMonotonicGenerationGuard(
  initial: number = 0
): MonotonicGenerationGuard {
  let generation = initial;
  return {
    current(): number {
      return generation;
    },
    next(): number {
      generation += 1;
      return generation;
    },
    isCurrent(token: number): boolean {
      return token === generation;
    },
  };
}

// ============================================================================
// 4. NotebookLM Tier Limits, Processing Thresholds & ZIP Safety Caps
// ============================================================================

export const NOTEBOOK_TIERS: readonly NotebookTier[] = ["free", "pro"] as const;

export const CANONICAL_TIER_LIMITS: Readonly<Record<NotebookTier, Readonly<TierLimits>>> = {
  free: {
    maxSources: 50,
    maxWordsPerSource: 500_000,
    maxFileSizePerSource: 200 * 1024 * 1024, // 200 MiB
  },
  pro: {
    maxSources: 300,
    maxWordsPerSource: 500_000,
    maxFileSizePerSource: 200 * 1024 * 1024, // 200 MiB
  },
} as const;

export const CANONICAL_PROCESSING_LIMITS = {
  CHUNK_THRESHOLD: 450_000,
  DEFAULT_SOFT_WARNING: 200_000,
  WEB_MAX_FILE_SIZE: 500 * 1024 * 1024, // 500 MiB
  MIN_CHUNK_WORDS: 1_000,
  CHUNK_OVERLAP_WORDS: 100,
  MAX_DIRECTORY_DEPTH: 50,
  MAX_FILES_PER_BUNDLE: 100,
  TARGET_BUNDLE_SIZE: 50_000,
  MAX_FILENAME_BYTES: 255,
  MAX_CHARS_PER_CHUNK: 4_500_000,
} as const;

export const CANONICAL_ZIP_SAFETY_LIMITS = {
  /** Maximum compressed input archive size (200 MiB) */
  maxArchiveBytes: 200 * 1024 * 1024,
  /** Maximum number of entries allowed in an archive */
  maxEntries: 2_000,
  /** Maximum uncompressed bytes for a single entry (50 MiB) */
  maxEntryUncompressedBytes: 50 * 1024 * 1024,
  /** Maximum cumulative uncompressed bytes across all entries (256 MiB) */
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
  /** Maximum expansion ratio before flagging as a ZIP bomb */
  maxCompressionRatio: 100,
  /** Minimum uncompressed entry size before ratio check applies (1 MiB) */
  ratioCheckMinBytes: 1 * 1024 * 1024,
} as const;

export interface ZipSafetyLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxEntryUncompressedBytes: number;
  maxTotalUncompressedBytes: number;
  maxCompressionRatio: number;
  ratioCheckMinBytes: number;
}

// ============================================================================
// 5. File Classification & Converter Routing Policy Table
// ============================================================================

export type ConverterKind =
  | "text"
  | "pdf"
  | "docx"
  | "xlsx"
  | "pptx"
  | "html"
  | "rtf"
  | "epub"
  | "ocr";

export const FILE_TIERS: readonly FileTier[] = [
  "passthrough",
  "conversion",
  "ocr",
  "unsupported",
] as const;

export const FILE_ACTIONS: readonly FileAction[] = [
  "keep",
  "convert",
  "chunk",
  "merge",
  "ocr",
  "skip",
  "fail",
] as const;

export const CONVERTER_KINDS: readonly ConverterKind[] = [
  "text",
  "pdf",
  "docx",
  "xlsx",
  "pptx",
  "html",
  "rtf",
  "epub",
  "ocr",
] as const;

export interface FileExtensionPolicy {
  readonly extension: string;
  readonly tier: Exclude<FileTier, "unsupported">;
  readonly converter: ConverterKind;
  readonly isCode: boolean;
  readonly isData: boolean;
  readonly language?: string;
}

export const FILE_EXTENSION_POLICY_ENTRIES: readonly FileExtensionPolicy[] = [
  // Plain text & Markdown
  { extension: "txt", tier: "passthrough", converter: "text", isCode: false, isData: false },
  { extension: "md", tier: "passthrough", converter: "text", isCode: false, isData: false, language: "markdown" },
  { extension: "mdx", tier: "passthrough", converter: "text", isCode: false, isData: false, language: "mdx" },

  // Data formats
  { extension: "json", tier: "passthrough", converter: "text", isCode: false, isData: true, language: "json" },
  { extension: "yaml", tier: "passthrough", converter: "text", isCode: false, isData: true, language: "yaml" },
  { extension: "yml", tier: "passthrough", converter: "text", isCode: false, isData: true, language: "yaml" },
  { extension: "xml", tier: "passthrough", converter: "text", isCode: false, isData: true, language: "xml" },
  { extension: "csv", tier: "passthrough", converter: "text", isCode: false, isData: true },
  { extension: "tsv", tier: "passthrough", converter: "text", isCode: false, isData: true },

  // Config files
  { extension: "ini", tier: "passthrough", converter: "text", isCode: false, isData: false, language: "ini" },
  { extension: "toml", tier: "passthrough", converter: "text", isCode: false, isData: false, language: "toml" },
  { extension: "env", tier: "passthrough", converter: "text", isCode: false, isData: false },
  { extension: "conf", tier: "passthrough", converter: "text", isCode: false, isData: false },
  { extension: "cfg", tier: "passthrough", converter: "text", isCode: false, isData: false },

  // Code files
  { extension: "py", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "python" },
  { extension: "js", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "javascript" },
  { extension: "ts", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "typescript" },
  { extension: "jsx", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "jsx" },
  { extension: "tsx", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "tsx" },
  { extension: "go", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "go" },
  { extension: "rs", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "rust" },
  { extension: "java", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "java" },
  { extension: "c", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "c" },
  { extension: "cpp", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "cpp" },
  { extension: "h", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "c" },
  { extension: "hpp", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "cpp" },
  { extension: "rb", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "ruby" },
  { extension: "php", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "php" },
  { extension: "swift", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "swift" },
  { extension: "kt", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "kotlin" },
  { extension: "sql", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "sql" },
  { extension: "sh", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "bash" },
  { extension: "bash", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "bash" },
  { extension: "zsh", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "zsh" },
  { extension: "ps1", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "powershell" },
  { extension: "r", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "r" },
  { extension: "scala", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "scala" },
  { extension: "lua", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "lua" },
  { extension: "pl", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "perl" },
  { extension: "m", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "matlab" },
  { extension: "css", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "css" },
  { extension: "scss", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "scss" },
  { extension: "sass", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "sass" },
  { extension: "less", tier: "passthrough", converter: "text", isCode: true, isData: false, language: "less" },

  // Conversion tier
  { extension: "pdf", tier: "conversion", converter: "pdf", isCode: false, isData: false },
  { extension: "docx", tier: "conversion", converter: "docx", isCode: false, isData: false },
  { extension: "doc", tier: "conversion", converter: "docx", isCode: false, isData: false },
  { extension: "xlsx", tier: "conversion", converter: "xlsx", isCode: false, isData: false },
  { extension: "xls", tier: "conversion", converter: "xlsx", isCode: false, isData: false },
  { extension: "pptx", tier: "conversion", converter: "pptx", isCode: false, isData: false },
  { extension: "ppt", tier: "conversion", converter: "pptx", isCode: false, isData: false },
  { extension: "html", tier: "conversion", converter: "html", isCode: false, isData: false, language: "html" },
  { extension: "htm", tier: "conversion", converter: "html", isCode: false, isData: false, language: "html" },
  { extension: "rtf", tier: "conversion", converter: "rtf", isCode: false, isData: false },
  { extension: "epub", tier: "conversion", converter: "epub", isCode: false, isData: false },

  // OCR tier
  { extension: "png", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "jpg", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "jpeg", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "gif", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "webp", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "tiff", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "tif", tier: "ocr", converter: "ocr", isCode: false, isData: false },
  { extension: "bmp", tier: "ocr", converter: "ocr", isCode: false, isData: false },
] as const;

export const BINARY_UNSUPPORTED_EXTENSIONS: readonly string[] = [
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "o",
  "obj",
  "class",
  "pyc",
  "pyo",
  "wasm",
  "zip",
  "tar",
  "gz",
  "rar",
  "7z",
  "iso",
  "dmg",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "flac",
  "mp4",
  "mov",
  "avi",
  "mkv",
  "webm",
] as const;

export const FILE_TIER_DEFAULT_ACTION: Readonly<Record<FileTier, FileAction>> = {
  passthrough: "keep",
  conversion: "convert",
  ocr: "ocr",
  unsupported: "fail",
} as const;

const EXTENSION_POLICY_MAP: ReadonlyMap<string, FileExtensionPolicy> = new Map(
  FILE_EXTENSION_POLICY_ENTRIES.map((entry) => [entry.extension, entry])
);

const BINARY_EXTENSION_SET: ReadonlySet<string> = new Set(BINARY_UNSUPPORTED_EXTENSIONS);

/**
 * Prototype-safe lookup of canonical extension policy.
 */
export function lookupExtensionPolicy(extension: string): FileExtensionPolicy | undefined {
  const normalized = extension.toLowerCase().replace(/^\./, "");
  return EXTENSION_POLICY_MAP.get(normalized);
}

/**
 * Prototype-safe check for explicitly blocked binary extensions.
 */
export function isBinaryUnsupportedExtension(extension: string): boolean {
  const normalized = extension.toLowerCase().replace(/^\./, "");
  return BINARY_EXTENSION_SET.has(normalized);
}

// ============================================================================
// 6. Error Severity & Recovery Policy Table
// ============================================================================

export const FLATPACK_ERROR_CODES: readonly FlatpackErrorCode[] = [
  "FILE_NOT_FOUND",
  "PERMISSION_DENIED",
  "DISK_FULL",
  "PATH_TOO_LONG",
  "CONVERSION_FAILED",
  "ENCODING_ERROR",
  "COPY_PROTECTED",
  "CORRUPTED_FILE",
  "UNSUPPORTED_FORMAT",
  "OCR_FAILED",
  "CHUNK_FAILED",
  "MERGE_FAILED",
  "EXCEEDS_WORD_LIMIT",
  "EXCEEDS_SIZE_LIMIT",
  "EXCEEDS_SOURCE_LIMIT",
  "OUT_OF_MEMORY",
  "TIMEOUT",
  "UNKNOWN",
] as const;

export const ERROR_SEVERITIES: readonly ErrorSeverity[] = [
  "warning",
  "error",
  "critical",
] as const;

export const ERROR_ACTIONS: readonly ErrorAction[] = [
  "skip",
  "retry",
  "abort",
] as const;

export interface ErrorPolicy {
  readonly defaultSeverity: ErrorSeverity;
  readonly recoverable: boolean;
  readonly fatal: boolean;
  readonly suggestedActions: readonly ErrorAction[];
}

export const ERROR_POLICY_TABLE: Readonly<Record<FlatpackErrorCode, ErrorPolicy>> = {
  FILE_NOT_FOUND: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry"],
  },
  PERMISSION_DENIED: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry"],
  },
  DISK_FULL: {
    defaultSeverity: "critical",
    recoverable: false,
    fatal: true,
    suggestedActions: ["abort"],
  },
  PATH_TOO_LONG: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry", "abort"],
  },
  CONVERSION_FAILED: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry"],
  },
  ENCODING_ERROR: {
    defaultSeverity: "warning",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry"],
  },
  COPY_PROTECTED: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip"],
  },
  CORRUPTED_FILE: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip"],
  },
  UNSUPPORTED_FORMAT: {
    defaultSeverity: "warning",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip"],
  },
  OCR_FAILED: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry"],
  },
  CHUNK_FAILED: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry", "abort"],
  },
  MERGE_FAILED: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry", "abort"],
  },
  EXCEEDS_WORD_LIMIT: {
    defaultSeverity: "warning",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry", "abort"],
  },
  EXCEEDS_SIZE_LIMIT: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "abort"],
  },
  EXCEEDS_SOURCE_LIMIT: {
    defaultSeverity: "warning",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "abort"],
  },
  OUT_OF_MEMORY: {
    defaultSeverity: "critical",
    recoverable: false,
    fatal: true,
    suggestedActions: ["abort"],
  },
  TIMEOUT: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry"],
  },
  UNKNOWN: {
    defaultSeverity: "error",
    recoverable: true,
    fatal: false,
    suggestedActions: ["skip", "retry", "abort"],
  },
} as const;

export function getErrorPolicy(code: FlatpackErrorCode): ErrorPolicy {
  if (Object.prototype.hasOwnProperty.call(ERROR_POLICY_TABLE, code)) {
    return ERROR_POLICY_TABLE[code];
  }
  return ERROR_POLICY_TABLE.UNKNOWN;
}
