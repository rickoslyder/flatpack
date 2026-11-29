/**
 * Pure Layer-0 ZIP Archive Safety Inspector
 *
 * Inspects raw ZIP Central Directory headers BEFORE any decompressor (JSZip,
 * mammoth, xlsx) touches compressed payloads, preventing:
 * - ZIP bombs (decompressed byte explosion / extreme compression ratio)
 * - Entry-count DoS
 * - Zip-slip path traversal (../, absolute paths, drive letters, NUL bytes)
 * - Truncated or corrupted ZIP structures
 */

import { CANONICAL_ZIP_SAFETY_LIMITS, type ZipSafetyLimits } from "../state/index.js";
import { FlatpackError, type FlatpackErrorCode } from "../types/index.js";
import { hasUnsafeControlChars, isWindowsReservedName, utf8ByteLength } from "./path-utils.js";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_U16_SENTINEL = 0xffff;
const ZIP64_U32_SENTINEL = 0xffffffff;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;

export interface ZipEntryMetadata {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  isDirectory: boolean;
}

export interface ZipInspectionResult {
  valid: boolean;
  entries: ZipEntryMetadata[];
  entryCount: number;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  error?: string;
  errorCode?: FlatpackErrorCode;
}

/**
 * Default ZIP safety limits sourced from canonical policy tables.
 */
export const DEFAULT_ZIP_SAFETY_LIMITS: Readonly<ZipSafetyLimits> = CANONICAL_ZIP_SAFETY_LIMITS;

/**
 * Check whether a buffer begins with a standard ZIP local-header or empty-archive signature.
 */
export function isZipBuffer(data: Uint8Array): boolean {
  if (data.byteLength < 4) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sig = view.getUint32(0, true);
  return sig === LOCAL_FILE_HEADER_SIGNATURE || sig === EOCD_SIGNATURE;
}

/**
 * Validate a ZIP archive entry path against zip-slip traversal, NUL/control bytes,
 * absolute paths, Windows drive letters, and reserved device names.
 * Allows a trailing "/" for directory entries.
 */
export function assertSafeZipEntryPath(entryPath: string): string {
  if (!entryPath || hasUnsafeControlChars(entryPath)) {
    throw new FlatpackError(
      `Unsafe ZIP entry path: contains empty name or control characters`,
      "CORRUPTED_FILE",
      "error",
      entryPath
    );
  }

  if (
    entryPath.startsWith("/") ||
    entryPath.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX_RE.test(entryPath)
  ) {
    throw new FlatpackError(
      `Unsafe ZIP entry path (absolute/drive path): "${entryPath}"`,
      "CORRUPTED_FILE",
      "error",
      entryPath
    );
  }

  const normalized = entryPath.replace(/\\/g, "/");
  const isDirectory = normalized.endsWith("/");
  const trimmed = isDirectory ? normalized.slice(0, -1) : normalized;

  if (!trimmed) {
    throw new FlatpackError(
      `Unsafe ZIP entry path (empty after slash): "${entryPath}"`,
      "CORRUPTED_FILE",
      "error",
      entryPath
    );
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new FlatpackError(
        `Zip-slip path traversal detected in entry: "${entryPath}"`,
        "CORRUPTED_FILE",
        "error",
        entryPath
      );
    }
    if (isWindowsReservedName(seg)) {
      throw new FlatpackError(
        `Unsafe Windows reserved name in ZIP entry: "${entryPath}"`,
        "CORRUPTED_FILE",
        "error",
        entryPath
      );
    }
    if (utf8ByteLength(seg) > 255) {
      throw new FlatpackError(
        `ZIP entry segment exceeds 255 UTF-8 bytes: "${entryPath}"`,
        "PATH_TOO_LONG",
        "error",
        entryPath
      );
    }
  }

  return normalized;
}

function invalidResult(
  error: string,
  errorCode: FlatpackErrorCode
): ZipInspectionResult {
  return {
    valid: false,
    entries: [],
    entryCount: 0,
    totalCompressedBytes: 0,
    totalUncompressedBytes: 0,
    error,
    errorCode,
  };
}

/**
 * Inspect a ZIP archive's Central Directory without decompressing any payload.
 */
export function inspectZipArchive(
  data: Uint8Array,
  customLimits?: Partial<ZipSafetyLimits>
): ZipInspectionResult {
  const limits: ZipSafetyLimits = {
    ...CANONICAL_ZIP_SAFETY_LIMITS,
    ...customLimits,
  };

  if (data.byteLength > limits.maxArchiveBytes) {
    return invalidResult(
      `Archive size (${data.byteLength} bytes) exceeds limit (${limits.maxArchiveBytes} bytes)`,
      "EXCEEDS_SIZE_LIMIT"
    );
  }

  if (data.byteLength < 22) {
    return invalidResult("Archive is too small to be a valid ZIP file", "CORRUPTED_FILE");
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // Locate End of Central Directory (EOCD) scanning backwards up to 64 KiB + 22 bytes
  const minEocdOffset = Math.max(0, data.byteLength - 65557);
  let eocdOffset = -1;
  for (let pos = data.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === data.byteLength) {
        eocdOffset = pos;
        break;
      }
    }
  }

  if (eocdOffset === -1) {
    return invalidResult("Invalid ZIP archive: missing End of Central Directory", "CORRUPTED_FILE");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  if (
    totalEntries === ZIP64_U16_SENTINEL ||
    centralDirSize === ZIP64_U32_SENTINEL ||
    centralDirOffset === ZIP64_U32_SENTINEL
  ) {
    return invalidResult(
      "ZIP64 archives exceeding standard 32-bit bounds are rejected for safety",
      "EXCEEDS_SIZE_LIMIT"
    );
  }

  if (totalEntries > limits.maxEntries) {
    return invalidResult(
      `Archive contains ${totalEntries} entries, exceeding maximum of ${limits.maxEntries}`,
      "EXCEEDS_SIZE_LIMIT"
    );
  }

  if (centralDirOffset + centralDirSize > eocdOffset) {
    return invalidResult(
      "Invalid ZIP archive: Central Directory extends past EOCD",
      "CORRUPTED_FILE"
    );
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ZipEntryMetadata[] = [];
  let cursor = centralDirOffset;
  const cdEnd = centralDirOffset + centralDirSize;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd) {
      return invalidResult(
        "Invalid ZIP archive: truncated Central Directory header",
        "CORRUPTED_FILE"
      );
    }

    if (view.getUint32(cursor, true) !== CENTRAL_DIR_HEADER_SIGNATURE) {
      return invalidResult(
        "Invalid ZIP archive: corrupt Central Directory entry signature",
        "CORRUPTED_FILE"
      );
    }

    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLength = view.getUint16(cursor + 28, true);
    const extraFieldLength = view.getUint16(cursor + 30, true);
    const fileCommentLength = view.getUint16(cursor + 32, true);

    if (compressedSize === ZIP64_U32_SENTINEL || uncompressedSize === ZIP64_U32_SENTINEL) {
      return invalidResult(
        "ZIP64 entry exceeding 4 GiB is rejected for safety",
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    const nameStart = cursor + 46;
    const nextCursor = nameStart + fileNameLength + extraFieldLength + fileCommentLength;
    if (nextCursor > cdEnd) {
      return invalidResult(
        "Invalid ZIP archive: entry name/extra fields exceed Central Directory bounds",
        "CORRUPTED_FILE"
      );
    }

    const rawName = decoder.decode(
      data.subarray(nameStart, nameStart + fileNameLength)
    );

    let normalizedName: string;
    try {
      normalizedName = assertSafeZipEntryPath(rawName);
    } catch (err) {
      const code = err instanceof FlatpackError ? err.code : "CORRUPTED_FILE";
      const message = err instanceof Error ? err.message : "Unsafe ZIP entry path";
      return invalidResult(message, code);
    }

    if (uncompressedSize > limits.maxEntryUncompressedBytes) {
      return invalidResult(
        `ZIP entry "${normalizedName}" uncompressed size (${uncompressedSize} bytes) exceeds limit (${limits.maxEntryUncompressedBytes} bytes)`,
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    if (uncompressedSize >= limits.ratioCheckMinBytes) {
      if (compressedSize === 0 || uncompressedSize / compressedSize > limits.maxCompressionRatio) {
        return invalidResult(
          `Suspicious ZIP compression ratio detected for "${normalizedName}" (${uncompressedSize} / ${compressedSize})`,
          "EXCEEDS_SIZE_LIMIT"
        );
      }
    }

    totalCompressedBytes += compressedSize;
    totalUncompressedBytes += uncompressedSize;

    if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
      return invalidResult(
        `ZIP total uncompressed size (${totalUncompressedBytes} bytes) exceeds limit (${limits.maxTotalUncompressedBytes} bytes)`,
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    entries.push({
      name: normalizedName,
      compressedSize,
      uncompressedSize,
      isDirectory: normalizedName.endsWith("/"),
    });

    cursor = nextCursor;
  }

  return {
    valid: true,
    entries,
    entryCount: entries.length,
    totalCompressedBytes,
    totalUncompressedBytes,
  };
}

/**
 * Assert that a ZIP archive passes all structural, zip-slip, and ZIP-bomb safety limits.
 */
export function assertSafeZipArchive(
  data: Uint8Array,
  customLimits?: Partial<ZipSafetyLimits>
): ZipInspectionResult {
  const result = inspectZipArchive(data, customLimits);
  if (!result.valid) {
    throw new FlatpackError(
      result.error || "Unsafe or corrupted ZIP archive",
      result.errorCode || "CORRUPTED_FILE",
      "error"
    );
  }
  return result;
}
