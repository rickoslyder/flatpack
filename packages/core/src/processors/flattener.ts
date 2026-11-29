/**
 * Path flattener
 * Converts directory paths to cross-platform safe flat filenames
 */

import type { PathSeparator } from "../types/index.js";
import { PATH_SEPARATORS, PROCESSING_LIMITS } from "../constants/index.js";
import {
  flattenPath,
  resolveCollision,
  getExtension,
  normalizePath,
  sanitizePathPart,
  sanitizeOutputFilename,
  isWindowsReservedName,
  hasUnsafeControlChars,
  utf8ByteLength,
  truncateToUtf8Bytes,
} from "../utils/index.js";

/**
 * Options for path flattening
 */
export interface FlattenOptions {
  /** Path separator style */
  separator?: PathSeparator;
  /** Whether to preserve some directory structure */
  preserveDepth?: number;
  /** Maximum filename byte length (capped at 255) */
  maxLength?: number;
  /** Output file extension (default: .md) */
  outputExtension?: string;
}

/**
 * Flatten a file path to a single cross-platform safe filename
 */
export function flattenFilePath(
  relativePath: string,
  options?: FlattenOptions
): string {
  const separator = options?.separator || "underscore";
  const sep = PATH_SEPARATORS[separator];
  const maxBytes = Math.max(
    16,
    Math.min(
      options?.maxLength ?? 200,
      PROCESSING_LIMITS.MAX_FILENAME_BYTES
    )
  );
  const outputExtension = options?.outputExtension ?? ".md";

  // Normalize and flatten the path (strips traversal, drive letters, NUL bytes)
  const normalized = normalizePath(relativePath);
  let flattened = flattenPath(normalized, separator);

  if (!flattened) {
    flattened = `unnamed${outputExtension}`;
  } else if (outputExtension.length > 0) {
    // Replace extension if needed
    const currentExt = getExtension(flattened);
    const desiredExt = outputExtension.replace(/^\./, "").toLowerCase();
    if (currentExt && currentExt !== desiredExt) {
      const baseName = flattened.slice(0, -(currentExt.length + 1));
      flattened = baseName + outputExtension;
    } else if (!currentExt) {
      flattened = flattened + outputExtension;
    }
  }

  return sanitizeOutputFilename(flattened, sep, maxBytes);
}

/**
 * Result of batch flattening
 */
export interface FlattenResult {
  /** Original path to flattened name mapping */
  mapping: Map<string, string>;
  /** Collisions that were resolved */
  collisions: Array<{ original: string; resolved: string }>;
}

/**
 * Flatten multiple file paths, resolving collisions deterministically and case-insensitively.
 */
export function flattenPaths(
  paths: string[],
  options?: FlattenOptions
): FlattenResult {
  const mapping = new Map<string, string>();
  const collisions: Array<{ original: string; resolved: string }> = [];
  const usedNames = new Set<string>();
  const sep = PATH_SEPARATORS[options?.separator || "underscore"];
  const maxBytes = Math.max(
    16,
    Math.min(
      options?.maxLength ?? 200,
      PROCESSING_LIMITS.MAX_FILENAME_BYTES
    )
  );

  for (const path of paths) {
    let flattened = flattenFilePath(path, options);

    if (usedNames.has(flattened.toLowerCase())) {
      const original = flattened;
      flattened = resolveCollision(flattened, usedNames, sep, maxBytes);
      collisions.push({ original, resolved: flattened });
    }

    usedNames.add(flattened.toLowerCase());
    mapping.set(path, flattened);
  }

  return { mapping, collisions };
}

/**
 * Generate chunk filenames for a split file
 */
export function generateChunkNames(
  baseName: string,
  chunkCount: number,
  options?: FlattenOptions
): string[] {
  const separator = PATH_SEPARATORS[options?.separator || "underscore"];
  const outputExtension = options?.outputExtension ?? ".md";
  const maxBytes = Math.max(
    16,
    Math.min(
      options?.maxLength ?? PROCESSING_LIMITS.MAX_FILENAME_BYTES,
      PROCESSING_LIMITS.MAX_FILENAME_BYTES
    )
  );
  const count = Math.max(1, Math.floor(chunkCount));

  // Get base without extension
  const safeBase = sanitizeOutputFilename(baseName, separator, maxBytes);
  const ext = getExtension(safeBase);
  const base = ext ? safeBase.slice(0, -(ext.length + 1)) : safeBase;

  const cleanExt = outputExtension
    ? `.${outputExtension.replace(/^\.+/, "").replace(/[<>:"/\\|?*\s.]/g, "")}`
    : "";
  const normalizedExt = cleanExt === "." ? "" : cleanExt;

  // Generate distinct names with padding, truncating base BEFORE appending _PartN
  const padLength = String(count).length;
  const names: string[] = [];

  for (let i = 1; i <= count; i++) {
    const partNum = String(i).padStart(padLength, "0");
    const partTag = `${separator}Part${partNum}`;
    const extBytes = utf8ByteLength(normalizedExt);
    const tagBytes = utf8ByteLength(partTag);
    const activeExt =
      tagBytes + extBytes + 1 <= maxBytes ? normalizedExt : "";
    const budget = Math.max(
      1,
      maxBytes - tagBytes - utf8ByteLength(activeExt)
    );
    let trimmedBase = truncateToUtf8Bytes(base, budget).replace(/[\s.]+$/g, "");
    if (!trimmedBase) {
      trimmedBase = "file";
    }
    if (isWindowsReservedName(trimmedBase)) {
      trimmedBase =
        truncateToUtf8Bytes(`${separator}${trimmedBase}`, budget).replace(/[\s.]+$/g, "") ||
        "file";
    }
    names.push(
      sanitizeOutputFilename(`${trimmedBase}${partTag}${activeExt}`, separator, maxBytes)
    );
  }

  return names;
}

/**
 * Generate bundle filename for merged files
 */
export function generateBundleName(
  folderPath: string,
  options?: FlattenOptions
): string {
  const separator = PATH_SEPARATORS[options?.separator || "underscore"];
  const outputExtension = options?.outputExtension ?? ".md";

  const normalized = normalizePath(folderPath);
  const parts = normalized
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    .map((segment) => sanitizePathPart(segment, separator))
    .filter(Boolean);

  if (parts.length === 0) {
    return sanitizeOutputFilename(`bundle${outputExtension}`, separator);
  }

  const name = parts.join(separator);
  return sanitizeOutputFilename(`${name}${separator}bundle${outputExtension}`, separator);
}

/**
 * Check if a filename is valid for the target OS
 */
export function isValidFilename(filename: string): boolean {
  if (!filename || filename.length === 0) {
    return false;
  }

  // Reject NUL and ASCII control chars
  if (hasUnsafeControlChars(filename)) {
    return false;
  }

  // Check for Windows forbidden characters
  if (/[<>:"/\\|?*]/.test(filename)) {
    return false;
  }

  // Check for reserved Windows names
  if (isWindowsReservedName(filename)) {
    return false;
  }

  // Check for leading/trailing spaces or dots
  if (/^\s|\s$|^\.|\.$/.test(filename)) {
    return false;
  }

  // Check UTF-8 byte length (ext4 / APFS / NTFS limit)
  if (utf8ByteLength(filename) > PROCESSING_LIMITS.MAX_FILENAME_BYTES) {
    return false;
  }

  return true;
}

/**
 * Sanitize a filename for cross-platform compatibility.
 * Delegates directly to canonical `sanitizeOutputFilename` so all length,
 * trailing-dot/space, surrogate-pair, and Windows reserved-name guarantees hold.
 */
export function sanitizeFilename(filename: string): string {
  return sanitizeOutputFilename(filename, "_");
}
