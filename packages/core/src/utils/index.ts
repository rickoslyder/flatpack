/**
 * @flatpack/core utilities
 */

// Path utilities
export {
  utf8ByteLength,
  truncateToUtf8Bytes,
  isWindowsReservedName,
  hasUnsafeControlChars,
  isSafeInputRelativePath,
  assertSafeInputRelativePath,
  isSafeRelativePath,
  assertSafeRelativePath,
  sanitizeOutputFilename,
  flattenPath,
  sanitizePathPart,
  slugify,
  getExtension,
  getBaseName,
  getDirectory,
  joinPath,
  normalizePath,
  getPathDepth,
  resolveCollision,
} from "./path-utils.js";

// ZIP safety utilities
export type {
  ZipEntryMetadata,
  ZipInspectionResult,
  ZipStreamHelper,
  StreamableZipEntry,
} from "./zip-safety.js";
export {
  DEFAULT_ZIP_SAFETY_LIMITS,
  isZipBuffer,
  isOle2Buffer,
  hasZipEocdSignature,
  assertSafeZipEntryPath,
  inspectZipArchive,
  assertSafeZipArchive,
  readZipEntryTextBounded,
} from "./zip-safety.js";

// String utilities
export {
  truncate,
  escapeYaml,
  escapeMarkdown,
  stripAnsi,
  formatBytes,
  formatDuration,
  formatNumber,
  capitalize,
  toTitleCase,
  normalizeWhitespace,
  isBlank,
  simpleHash,
  generateId,
} from "./string-utils.js";

// Glob matching
export { GlobMatcher, createMatcher, matchesPattern, matchesAny } from "./glob-matcher.js";

// Word counting
export type { WordCountResult } from "./word-counter.js";
export {
  countWords,
  estimateWordCount,
  countCodeWords,
  analyzeWordCount,
  exceedsLimit,
  limitUsagePercent,
} from "./word-counter.js";

// Encoding detection
export type { EncodingInfo } from "./encoding-detector.js";
export {
  detectEncoding,
  decodeContent,
  stripBom,
  getBomBytes,
} from "./encoding-detector.js";
