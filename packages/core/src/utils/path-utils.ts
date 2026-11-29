/**
 * Path manipulation and safety utilities (Layer-0 pure primitives)
 */

import { PATH_SEPARATORS } from "../constants/index.js";
import { CANONICAL_PROCESSING_LIMITS } from "../state/index.js";
import { FlatpackError, type PathSeparator } from "../types/index.js";

const WINDOWS_RESERVED_BASE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_NUL_RE = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_NUL_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:(?:[/\\]|$)/;
const FORBIDDEN_FILENAME_CHARS_RE = /[<>:"/\\|?*]/;
const FORBIDDEN_FILENAME_CHARS_GLOBAL_RE = /[<>:"/\\|?*]/g;

/**
 * Compute exact UTF-8 byte length of a string without Node Buffer dependency.
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // High surrogate + low surrogate = 4 UTF-8 bytes
      if (i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Truncate a string so its UTF-8 byte length is <= maxBytes without splitting surrogate pairs.
 */
export function truncateToUtf8Bytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(str) <= maxBytes) return str;

  let bytes = 0;
  let endIndex = 0;

  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    let charBytes = 3;
    let step = 1;

    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      }
    }

    if (bytes + charBytes > maxBytes) {
      break;
    }

    bytes += charBytes;
    endIndex = i + step;
    if (step === 2) i++;
  }

  return str.slice(0, endIndex);
}

/**
 * Check whether a filename (with or without extension) is a Windows reserved device name.
 * Strips trailing spaces and dots before the first dot to match Windows DOS device resolution
 * (e.g., "CON .txt" resolves to device CON on Windows).
 */
export function isWindowsReservedName(filename: string): boolean {
  const trimmed = filename.trim();
  if (!trimmed) return false;
  const firstDot = trimmed.indexOf(".");
  const rawBase = firstDot === -1 ? trimmed : trimmed.slice(0, firstDot);
  const base = rawBase.replace(/[\s.]+$/g, "");
  return WINDOWS_RESERVED_BASE_RE.test(base);
}

/**
 * Check whether a string contains NUL or ASCII control characters.
 */
export function hasUnsafeControlChars(value: string): boolean {
  return CONTROL_OR_NUL_RE.test(value);
}

/**
 * Validate whether an INPUT relative path is safe against directory traversal and
 * control/NUL injection without rejecting valid macOS/Linux input characters such as
 * colons (e.g., "Screenshot 10:30:00.png") or trailing spaces.
 */
export function isSafeInputRelativePath(path: string): boolean {
  if (!path || hasUnsafeControlChars(path)) {
    return false;
  }
  if (path.startsWith("/") || path.startsWith("\\") || WINDOWS_DRIVE_ROOT_RE.test(path)) {
    return false;
  }

  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
  }

  return true;
}

/**
 * Assert that an input relative path is free of traversal/control characters and
 * return its forward-slash normalized form.
 */
export function assertSafeInputRelativePath(
  path: string,
  label: string = "input path"
): string {
  if (!isSafeInputRelativePath(path)) {
    throw new FlatpackError(
      `Unsafe ${label}: "${path.replace(CONTROL_OR_NUL_GLOBAL_RE, "?")}"`,
      "PERMISSION_DENIED",
      "error",
      path
    );
  }
  return path.replace(/\\/g, "/");
}

/**
 * Validate whether a relative path is safe for filesystem or ZIP output:
 * - non-empty
 * - no NUL or control characters
 * - not absolute (no leading / or \ and no Windows drive letter like C:)
 * - no "." or ".." traversal segments
 * - no forbidden filename characters or Windows reserved segment names
 * - every segment <= MAX_FILENAME_BYTES UTF-8 bytes
 */
export function isSafeRelativePath(path: string): boolean {
  if (!path || hasUnsafeControlChars(path)) {
    return false;
  }
  if (path.startsWith("/") || path.startsWith("\\") || WINDOWS_DRIVE_PREFIX_RE.test(path)) {
    return false;
  }

  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
    if (FORBIDDEN_FILENAME_CHARS_RE.test(segment)) {
      return false;
    }
    if (isWindowsReservedName(segment)) {
      return false;
    }
    if (/^\s|\s$|\.$/.test(segment)) {
      return false;
    }
    if (utf8ByteLength(segment) > CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES) {
      return false;
    }
  }

  return true;
}

/**
 * Assert that a relative path is safe and return its forward-slash normalized form.
 */
export function assertSafeRelativePath(path: string, label: string = "path"): string {
  if (!isSafeRelativePath(path)) {
    throw new FlatpackError(
      `Unsafe ${label}: "${path.replace(CONTROL_OR_NUL_GLOBAL_RE, "?")}"`,
      "PERMISSION_DENIED",
      "error",
      path
    );
  }
  return path.replace(/\\/g, "/");
}

/**
 * Sanitize a single output filename for cross-platform filesystem & ZIP safety.
 * Guarantees:
 * - no NUL/control bytes, no path separators, no Windows forbidden characters
 * - no Windows reserved device names (prefixes with separator)
 * - non-empty (falls back to "unnamed")
 * - UTF-8 byte length <= maxBytes (default 255), preserving extension
 */
export function sanitizeOutputFilename(
  filename: string,
  separator: string = "_",
  maxBytes: number = CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES
): string {
  const safeSep = separator === "-" ? "-" : "_";
  const requestedMax = Number.isFinite(maxBytes)
    ? Math.floor(maxBytes)
    : CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES;
  const effectiveMaxBytes = Math.max(
    1,
    Math.min(requestedMax, CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES)
  );

  // Strip NUL and control characters
  const cleaned = filename.replace(CONTROL_OR_NUL_GLOBAL_RE, "");

  // Extract extension from cleaned filename
  const lastDotIndex = cleaned.lastIndexOf(".");
  const hasExtension = lastDotIndex > 0 && lastDotIndex < cleaned.length - 1;
  let baseName = hasExtension ? cleaned.slice(0, lastDotIndex) : cleaned;
  let extension = hasExtension ? cleaned.slice(lastDotIndex) : "";

  // Sanitize base name and extension separately
  const edgeTrimRegex = new RegExp(`^[\\s.${escapeRegex(safeSep)}]+|[\\s.${escapeRegex(safeSep)}]+$`, "g");
  const sepRegex = new RegExp(`[${escapeRegex(safeSep)}]+`, "g");

  baseName = baseName
    .replace(FORBIDDEN_FILENAME_CHARS_GLOBAL_RE, safeSep)
    .replace(/\s+/g, safeSep)
    .replace(sepRegex, safeSep)
    .replace(edgeTrimRegex, "");

  if (extension) {
    const extBody = extension
      .slice(1)
      .replace(FORBIDDEN_FILENAME_CHARS_GLOBAL_RE, "")
      .replace(/\s+/g, "")
      .replace(/\.+/g, "");
    extension = extBody ? `.${extBody}` : "";
  }

  // Cap extension byte length so base always has space
  if (
    utf8ByteLength(extension) > Math.floor(effectiveMaxBytes / 2) ||
    utf8ByteLength(extension) >= effectiveMaxBytes
  ) {
    extension = "";
  }

  if (!baseName || baseName === "." || baseName === "..") {
    baseName = "unnamed";
  }

  // Escape Windows reserved names
  if (isWindowsReservedName(baseName)) {
    baseName = `${safeSep}${baseName}`;
  }

  // Enforce UTF-8 byte budget while preserving extension
  const extBytes = utf8ByteLength(extension);
  const maxBaseBytes = Math.max(1, effectiveMaxBytes - extBytes);
  if (utf8ByteLength(baseName) > maxBaseBytes) {
    baseName = truncateToUtf8Bytes(baseName, maxBaseBytes).replace(/[\s.]+$/g, "");
    if (!baseName) {
      baseName = truncateToUtf8Bytes("unnamed", maxBaseBytes) || "f";
    }
    if (isWindowsReservedName(baseName)) {
      baseName = truncateToUtf8Bytes(`${safeSep}${baseName}`, maxBaseBytes).replace(/[\s.]+$/g, "");
      if (!baseName) {
        baseName = "f";
      }
    }
  }

  // Final safety check on tiny budgets where fallback itself might exceed maxBaseBytes
  if (utf8ByteLength(baseName) > maxBaseBytes) {
    baseName = truncateToUtf8Bytes(baseName, maxBaseBytes).replace(/[\s.]+$/g, "") || "f";
  }

  return `${baseName}${extension}`;
}

/**
 * Flatten a path into a single cross-platform safe filename by replacing separators.
 * Strips drive prefixes, NUL/control characters, and traversal segments ("." / "..").
 * e.g., "folder/sub/file.txt" -> "folder_sub_file.txt"
 */
export function flattenPath(
  relativePath: string,
  separator: PathSeparator = "underscore"
): string {
  const sep = PATH_SEPARATORS[separator];

  // Strip NUL/control chars, normalize slashes, drop Windows drive letter prefix
  const cleaned = relativePath
    .replace(CONTROL_OR_NUL_GLOBAL_RE, "")
    .replace(/\\/g, "/")
    .replace(WINDOWS_DRIVE_PREFIX_RE, "");

  // Split into safe parts, rejecting empty, ".", and ".." traversal segments
  const parts = cleaned
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");

  if (parts.length === 0) {
    return "";
  }

  // Get the filename (last part)
  const filename = parts.pop()!;

  // Get the extension
  const lastDotIndex = filename.lastIndexOf(".");
  const hasExtension = lastDotIndex > 0 && lastDotIndex < filename.length - 1;
  const baseName = hasExtension ? filename.slice(0, lastDotIndex) : filename;
  const extension = hasExtension ? filename.slice(lastDotIndex) : "";

  if (parts.length === 0) {
    return sanitizeOutputFilename(filename, sep);
  }

  const flattenedParts = [...parts, baseName]
    .map((part) => sanitizePathPart(part, sep))
    .filter(Boolean);

  const combined = (flattenedParts.length > 0 ? flattenedParts.join(sep) : "unnamed") + extension;
  return sanitizeOutputFilename(combined, sep);
}

/**
 * Sanitize a path part for use in flattened filename
 */
export function sanitizePathPart(part: string, separator: string): string {
  // Strip control characters and replace problematic characters with separator
  let sanitized = part
    .replace(CONTROL_OR_NUL_GLOBAL_RE, "")
    .replace(FORBIDDEN_FILENAME_CHARS_GLOBAL_RE, separator) // Windows forbidden chars
    .replace(/\s+/g, separator) // Whitespace
    .replace(/\.+/g, separator); // Dots (except extension)

  // Collapse multiple separators
  const sepRegex = new RegExp(`[${escapeRegex(separator)}]+`, "g");
  sanitized = sanitized.replace(sepRegex, separator);

  // Trim separators from ends
  sanitized = sanitized.replace(new RegExp(`^[${escapeRegex(separator)}]+`), "");
  sanitized = sanitized.replace(new RegExp(`[${escapeRegex(separator)}]+$`), "");

  return sanitized;
}

/**
 * Create a slug from a string (lowercase, alphanumeric with separators)
 */
export function slugify(str: string, separator: string = "-"): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "") // Remove non-word chars
    .replace(/[\s_-]+/g, separator) // Replace spaces/underscores with separator
    .replace(new RegExp(`^[${escapeRegex(separator)}]+`), "") // Trim from start
    .replace(new RegExp(`[${escapeRegex(separator)}]+$`), ""); // Trim from end
}

/**
 * Get the file extension from a path (lowercase, without dot)
 */
export function getExtension(path: string): string {
  const cleaned = path.replace(CONTROL_OR_NUL_GLOBAL_RE, "");
  const filename = cleaned.split(/[/\\]/).pop() || "";
  const lastDotIndex = filename.lastIndexOf(".");

  if (lastDotIndex <= 0 || lastDotIndex === filename.length - 1) {
    return "";
  }

  return filename.slice(lastDotIndex + 1).toLowerCase();
}

/**
 * Get the filename without extension
 */
export function getBaseName(path: string): string {
  const cleaned = path.replace(CONTROL_OR_NUL_GLOBAL_RE, "");
  const filename = cleaned.split(/[/\\]/).pop() || "";
  const lastDotIndex = filename.lastIndexOf(".");

  if (lastDotIndex <= 0) {
    return filename;
  }

  return filename.slice(0, lastDotIndex);
}

/**
 * Get the directory portion of a path
 */
export function getDirectory(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");

  if (lastSlash === -1) {
    return "";
  }

  return normalized.slice(0, lastSlash);
}

/**
 * Join path parts with forward slash
 */
export function joinPath(...parts: string[]): string {
  return parts
    .filter(Boolean)
    .join("/")
    .replace(/\/+/g, "/");
}

/**
 * Normalize a path to use forward slashes
 */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Calculate the depth of a path (number of directory levels)
 */
export function getPathDepth(path: string): number {
  const normalized = normalizePath(path);
  const parts = normalized.split("/").filter(Boolean);

  // Don't count the filename itself
  return Math.max(0, parts.length - 1);
}

/**
 * Escape special regex characters in a string
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a case-insensitive lookup set from an arbitrary set of names.
 */
function toLowerSet(names: ReadonlySet<string>): Set<string> {
  const lower = new Set<string>();
  for (const entry of names) {
    lower.add(entry.toLowerCase());
  }
  return lower;
}

/**
 * Resolve a collision by adding a numeric suffix (case-insensitive & byte-length safe).
 * e.g., "file.md" -> "file_1.md", "file_2.md", etc.
 */
export function resolveCollision(
  name: string,
  existingNames: Set<string>,
  separator: string = "_",
  maxBytes: number = CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES
): string {
  const safeSep = separator === "-" ? "-" : "_";
  const requestedMax = Number.isFinite(maxBytes)
    ? Math.floor(maxBytes)
    : CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES;
  const effectiveMaxBytes = Math.max(
    1,
    Math.min(requestedMax, CANONICAL_PROCESSING_LIMITS.MAX_FILENAME_BYTES)
  );
  const safeName = sanitizeOutputFilename(name, safeSep, effectiveMaxBytes);
  const lowerExisting = toLowerSet(existingNames);

  if (!lowerExisting.has(safeName.toLowerCase())) {
    return safeName;
  }

  const lastDotIndex = safeName.lastIndexOf(".");
  const hasExtension = lastDotIndex > 0 && lastDotIndex < safeName.length - 1;
  const baseName = hasExtension ? safeName.slice(0, lastDotIndex) : safeName;
  const extension = hasExtension ? safeName.slice(lastDotIndex) : "";
  const extBytes = utf8ByteLength(extension);

  let counter = 1;
  let candidate: string;

  do {
    const suffix = `${safeSep}${counter}`;
    const suffixBytes = utf8ByteLength(suffix);
    const activeExt =
      suffixBytes + extBytes + 1 <= effectiveMaxBytes ? extension : "";
    const activeExtBytes = activeExt ? extBytes : 0;

    if (suffixBytes + activeExtBytes + 1 <= effectiveMaxBytes) {
      const budget = effectiveMaxBytes - suffixBytes - activeExtBytes;
      let trimmedBase = truncateToUtf8Bytes(baseName, budget).replace(/[\s.]+$/g, "");
      if (!trimmedBase) {
        trimmedBase = "f";
      }
      candidate = `${trimmedBase}${suffix}${activeExt}`;
      if (isWindowsReservedName(candidate)) {
        const escapedBase =
          truncateToUtf8Bytes(`${safeSep}${trimmedBase}`, budget).replace(/[\s.]+$/g, "") || "f";
        candidate = `${escapedBase}${suffix}${activeExt}`;
      }
    } else if (utf8ByteLength(String(counter)) <= effectiveMaxBytes) {
      candidate = String(counter);
    } else {
      throw new FlatpackError(
        `Unable to resolve collision for "${safeName}" within ${effectiveMaxBytes} UTF-8 bytes`,
        "PATH_TOO_LONG",
        "error",
        name
      );
    }

    counter++;
  } while (lowerExisting.has(candidate.toLowerCase()));

  return candidate;
}
