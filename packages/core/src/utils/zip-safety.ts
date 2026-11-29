/**
 * Pure Layer-0 ZIP Archive Safety Inspector & Streaming Deflate Bounds Verifier
 *
 * Inspects raw ZIP EOCD, Central Directory, Local File Headers, AND incrementally
 * verifies actual RFC 1951 Deflate expansion bounds in O(1) memory BEFORE any
 * downstream decompressor (JSZip, mammoth, xlsx) touches compressed payloads:
 * - Blocks spoofed Central Directory `uncompressedSize` ZIP bombs immediately
 * - Blocks self-extracting (SFX) non-zero preamble ZIP bombs (e.g., "JUNK" + zip)
 * - Blocks fake EOCDs in comments, trailing unindexed CD entries, multi-disk & ZIP64 archives
 * - Blocks overlapping local entry payloads, entry-count DoS, and extreme expansion ratios
 * - Blocks zip-slip path traversal, forbidden Windows characters, trailing spaces/dots,
 *   and Windows reserved device names (including "CON .txt")
 */

import { CANONICAL_ZIP_SAFETY_LIMITS, type ZipSafetyLimits } from "../state/index.js";
import { FlatpackError, type FlatpackErrorCode } from "../types/index.js";
import { hasUnsafeControlChars, isWindowsReservedName, utf8ByteLength } from "./path-utils.js";

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_DIR_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_U16_SENTINEL = 0xffff;
const ZIP64_U32_SENTINEL = 0xffffffff;
const COMPRESSION_STORED = 0;
const COMPRESSION_DEFLATE = 8;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
const FORBIDDEN_ZIP_SEGMENT_CHARS_RE = /[<>:"/\\|?*]/;
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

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
 * Check whether a buffer begins cleanly with a standard ZIP local-header or empty-archive signature.
 */
export function isZipBuffer(data: Uint8Array): boolean {
  if (data.byteLength < 4) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sig = view.getUint32(0, true);
  return sig === LOCAL_FILE_HEADER_SIGNATURE || sig === EOCD_SIGNATURE;
}

/**
 * Check whether a buffer begins with the legacy OLE2 / Compound File Binary header.
 */
export function isOle2Buffer(data: Uint8Array): boolean {
  if (data.byteLength < OLE2_MAGIC.length) return false;
  for (let i = 0; i < OLE2_MAGIC.length; i++) {
    if (data[i] !== OLE2_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Detect whether a buffer contains a ZIP End of Central Directory (EOCD) signature
 * anywhere within the tail 64 KiB + 22 bytes — including SFX-prefixed archives
 * (e.g., "JUNK" + zip) where `isZipBuffer(data)` returns `false`.
 */
export function hasZipEocdSignature(data: Uint8Array): boolean {
  if (data.byteLength < 22) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const minOffset = Math.max(0, data.byteLength - 65557);
  for (let pos = data.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a ZIP archive entry path against zip-slip traversal, NUL/control bytes,
 * absolute paths, Windows drive letters, Windows forbidden chars, trailing spaces/dots,
 * and Windows reserved device names.
 * Allows a trailing "/" for directory entries and leading-dot names like "_rels/.rels".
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
    if (FORBIDDEN_ZIP_SEGMENT_CHARS_RE.test(seg)) {
      throw new FlatpackError(
        `Unsafe forbidden character in ZIP entry: "${entryPath}"`,
        "CORRUPTED_FILE",
        "error",
        entryPath
      );
    }
    if (/^\s|\s$|\.$/.test(seg)) {
      throw new FlatpackError(
        `Unsafe leading/trailing whitespace or trailing dot in ZIP entry: "${entryPath}"`,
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

// ============================================================================
// Pure-TS O(1)-Memory RFC 1951 Streaming Deflate Byte-Counter
// ============================================================================

const CODE_LEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15] as const;

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
] as const;

const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
] as const;

const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
] as const;

const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
] as const;

interface HuffmanTable {
  counts: Int32Array;
  symbols: Uint16Array;
  maxLen: number;
}

class BitReader {
  private pos: number;
  private bitBuf: number = 0;
  private bitCount: number = 0;

  constructor(
    private readonly data: Uint8Array,
    start: number,
    private readonly end: number
  ) {
    this.pos = start;
  }

  readBit(): number {
    if (this.bitCount === 0) {
      if (this.pos >= this.end) return -1;
      this.bitBuf = this.data[this.pos++]!;
      this.bitCount = 8;
    }
    const bit = this.bitBuf & 1;
    this.bitBuf >>>= 1;
    this.bitCount--;
    return bit;
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    while (this.bitCount < n) {
      if (this.pos >= this.end) return -1;
      this.bitBuf |= this.data[this.pos++]! << this.bitCount;
      this.bitCount += 8;
    }
    const mask = (1 << n) - 1;
    const val = this.bitBuf & mask;
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return val;
  }

  alignToByte(): void {
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  readUint16LE(): number {
    if (this.pos + 2 > this.end) return -1;
    const lo = this.data[this.pos++]!;
    const hi = this.data[this.pos++]!;
    return lo | (hi << 8);
  }

  skipBytes(n: number): boolean {
    if (this.pos + n > this.end) return false;
    this.pos += n;
    return true;
  }
}

function buildHuffmanTable(
  lengths: Uint8Array,
  offset: number,
  count: number
): HuffmanTable | null {
  const counts = new Int32Array(16);
  let maxLen = 0;

  for (let i = 0; i < count; i++) {
    const len = lengths[offset + i]!;
    if (len > 15) return null;
    counts[len] = counts[len]! + 1;
    if (len > maxLen) maxLen = len;
  }

  if (maxLen === 0) {
    return { counts, symbols: new Uint16Array(0), maxLen: 0 };
  }

  // Reject oversubscribed Huffman code sets
  let left = 1;
  for (let len = 1; len <= 15; len++) {
    left = (left << 1) - counts[len]!;
    if (left < 0) return null;
  }

  const offsets = new Int32Array(16);
  let total = 0;
  for (let len = 1; len <= 15; len++) {
    offsets[len] = total;
    total += counts[len]!;
  }

  const symbols = new Uint16Array(total);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[offset + sym]!;
    if (len !== 0) {
      const idx = offsets[len]!;
      offsets[len] = idx + 1;
      symbols[idx] = sym;
    }
  }

  return { counts, symbols, maxLen };
}

function decodeHuffmanSymbol(reader: BitReader, table: HuffmanTable): number {
  if (table.maxLen === 0) return -1;
  let code = 0;
  let first = 0;
  let index = 0;

  for (let len = 1; len <= table.maxLen; len++) {
    const bit = reader.readBit();
    if (bit < 0) return -1;
    code |= bit;
    const count = table.counts[len]!;
    if (code - count < first) {
      return table.symbols[index + (code - first)]!;
    }
    index += count;
    first = (first + count) << 1;
    code <<= 1;
  }

  return -1;
}

const FIXED_LITLEN_TABLE: HuffmanTable = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildHuffmanTable(lengths, 0, 288)!;
})();

const FIXED_DIST_TABLE: HuffmanTable = (() => {
  const lengths = new Uint8Array(32);
  lengths.fill(5);
  return buildHuffmanTable(lengths, 0, 32)!;
})();

type DeflateMeasureResult =
  | { status: "ok"; inflatedBytes: number }
  | { status: "exceeded"; inflatedBytes: number }
  | { status: "corrupt"; reason: string };

/**
 * Incrementally verify a raw RFC 1951 Deflate stream in O(1) memory,
 * aborting immediately the instant actual inflated bytes exceed `maxBytes`.
 */
function measureDeflateRawBounded(
  data: Uint8Array,
  start: number,
  end: number,
  maxBytes: number
): DeflateMeasureResult {
  const reader = new BitReader(data, start, end);
  let inflatedBytes = 0;

  let bfinal = 0;
  while (bfinal === 0) {
    bfinal = reader.readBit();
    if (bfinal < 0) {
      return { status: "corrupt", reason: "Truncated Deflate block header" };
    }
    const btype = reader.readBits(2);
    if (btype < 0 || btype === 3) {
      return { status: "corrupt", reason: "Invalid Deflate block type" };
    }

    if (btype === 0) {
      reader.alignToByte();
      const len = reader.readUint16LE();
      const nlen = reader.readUint16LE();
      if (len < 0 || nlen < 0 || ((len ^ 0xffff) & 0xffff) !== nlen) {
        return { status: "corrupt", reason: "Corrupt stored Deflate block length" };
      }
      if (!reader.skipBytes(len)) {
        return { status: "corrupt", reason: "Truncated stored Deflate block payload" };
      }
      inflatedBytes += len;
      if (inflatedBytes > maxBytes) {
        return { status: "exceeded", inflatedBytes };
      }
      continue;
    }

    let litLenTable: HuffmanTable;
    let distTable: HuffmanTable;

    if (btype === 1) {
      litLenTable = FIXED_LITLEN_TABLE;
      distTable = FIXED_DIST_TABLE;
    } else {
      const hlitBits = reader.readBits(5);
      const hdistBits = reader.readBits(5);
      const hclenBits = reader.readBits(4);
      if (hlitBits < 0 || hdistBits < 0 || hclenBits < 0) {
        return { status: "corrupt", reason: "Truncated dynamic Huffman header" };
      }
      const hlit = hlitBits + 257;
      const hdist = hdistBits + 1;
      const hclen = hclenBits + 4;
      if (hlit > 286 || hdist > 32) {
        return { status: "corrupt", reason: "Invalid dynamic Huffman table dimensions" };
      }

      const codeLenLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        const bits = reader.readBits(3);
        if (bits < 0) {
          return { status: "corrupt", reason: "Truncated code-length Huffman table" };
        }
        codeLenLengths[CODE_LEN_ORDER[i]!] = bits;
      }

      const codeLenTable = buildHuffmanTable(codeLenLengths, 0, 19);
      if (!codeLenTable || codeLenTable.maxLen === 0) {
        return { status: "corrupt", reason: "Invalid code-length Huffman table" };
      }

      const totalLengths = hlit + hdist;
      const combined = new Uint8Array(totalLengths);
      let idx = 0;

      while (idx < totalLengths) {
        const sym = decodeHuffmanSymbol(reader, codeLenTable);
        if (sym < 0) {
          return { status: "corrupt", reason: "Invalid symbol in dynamic Huffman lengths" };
        }
        if (sym < 16) {
          combined[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) {
            return { status: "corrupt", reason: "Repeat code without previous length" };
          }
          const extra = reader.readBits(2);
          if (extra < 0) {
            return { status: "corrupt", reason: "Truncated repeat-previous code" };
          }
          const repeat = 3 + extra;
          if (idx + repeat > totalLengths) {
            return { status: "corrupt", reason: "Dynamic Huffman length overrun" };
          }
          const prev = combined[idx - 1]!;
          for (let r = 0; r < repeat; r++) {
            combined[idx++] = prev;
          }
        } else if (sym === 17) {
          const extra = reader.readBits(3);
          if (extra < 0) {
            return { status: "corrupt", reason: "Truncated short zero-run code" };
          }
          const repeat = 3 + extra;
          if (idx + repeat > totalLengths) {
            return { status: "corrupt", reason: "Dynamic Huffman zero-run overrun" };
          }
          idx += repeat;
        } else if (sym === 18) {
          const extra = reader.readBits(7);
          if (extra < 0) {
            return { status: "corrupt", reason: "Truncated long zero-run code" };
          }
          const repeat = 11 + extra;
          if (idx + repeat > totalLengths) {
            return { status: "corrupt", reason: "Dynamic Huffman long zero-run overrun" };
          }
          idx += repeat;
        } else {
          return { status: "corrupt", reason: "Out-of-range code-length symbol" };
        }
      }

      const builtLit = buildHuffmanTable(combined, 0, hlit);
      const builtDist = buildHuffmanTable(combined, hlit, hdist);
      if (!builtLit || builtLit.maxLen === 0 || !builtDist) {
        return { status: "corrupt", reason: "Invalid dynamic literal/distance Huffman table" };
      }
      litLenTable = builtLit;
      distTable = builtDist;
    }

    // Decode symbols in this block and count actual inflated bytes incrementally
    while (true) {
      const sym = decodeHuffmanSymbol(reader, litLenTable);
      if (sym < 0) {
        return { status: "corrupt", reason: "Invalid Huffman literal/length symbol" };
      }
      if (sym < 256) {
        inflatedBytes += 1;
        if (inflatedBytes > maxBytes) {
          return { status: "exceeded", inflatedBytes };
        }
      } else if (sym === 256) {
        break;
      } else if (sym <= 285) {
        const lenIdx = sym - 257;
        const extraLen = reader.readBits(LENGTH_EXTRA[lenIdx]!);
        if (extraLen < 0) {
          return { status: "corrupt", reason: "Truncated Deflate match length" };
        }
        const matchLen = LENGTH_BASE[lenIdx]! + extraLen;

        const distSym = decodeHuffmanSymbol(reader, distTable);
        if (distSym < 0 || distSym > 29) {
          return { status: "corrupt", reason: "Invalid Deflate distance symbol" };
        }
        const extraDist = reader.readBits(DIST_EXTRA[distSym]!);
        if (extraDist < 0) {
          return { status: "corrupt", reason: "Truncated Deflate match distance" };
        }
        const dist = DIST_BASE[distSym]! + extraDist;
        if (dist > 32768 || dist > inflatedBytes) {
          return { status: "corrupt", reason: "Deflate back-reference exceeds emitted output" };
        }

        inflatedBytes += matchLen;
        if (inflatedBytes > maxBytes) {
          return { status: "exceeded", inflatedBytes };
        }
      } else {
        return { status: "corrupt", reason: "Reserved Deflate length symbol" };
      }
    }
  }

  return { status: "ok", inflatedBytes };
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

function bytesEqualSlice(
  data: Uint8Array,
  offsetA: number,
  offsetB: number,
  length: number
): boolean {
  for (let i = 0; i < length; i++) {
    if (data[offsetA + i] !== data[offsetB + i]) {
      return false;
    }
  }
  return true;
}

/**
 * Inspect a ZIP archive's EOCD, Central Directory, Local File Headers, AND actual
 * incremental Deflate expansion bounds (without buffering decompressed payloads).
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

  // Reject self-extracting (SFX) or arbitrary preambles before ZIP headers
  const startSig = view.getUint32(0, true);
  if (startSig !== LOCAL_FILE_HEADER_SIGNATURE && startSig !== EOCD_SIGNATURE) {
    return invalidResult(
      "Invalid ZIP archive: unexpected non-ZIP preamble before archive header",
      "CORRUPTED_FILE"
    );
  }

  // Scan the entire EOCD tail window to prevent spoofed EOCD signatures inside comments
  const minEocdOffset = Math.max(0, data.byteLength - 65557);
  const eocdCandidates: number[] = [];
  for (let pos = data.byteLength - 22; pos >= minEocdOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === data.byteLength) {
        eocdCandidates.push(pos);
      }
    }
  }

  if (eocdCandidates.length === 0) {
    return invalidResult("Invalid ZIP archive: missing End of Central Directory", "CORRUPTED_FILE");
  }

  if (eocdCandidates.length > 1) {
    return invalidResult(
      "Invalid ZIP archive: ambiguous or spoofed End of Central Directory signature",
      "CORRUPTED_FILE"
    );
  }

  const eocdOffset = eocdCandidates[0]!;

  // Also reject any EOCD comment bytes containing an embedded EOCD signature
  const commentStart = eocdOffset + 22;
  for (let pos = commentStart; pos + 4 <= data.byteLength; pos++) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      return invalidResult(
        "Invalid ZIP archive: EOCD comment contains embedded EOCD signature",
        "CORRUPTED_FILE"
      );
    }
  }

  // Reject ZIP64 EOCD Locator immediately preceding EOCD
  if (
    eocdOffset >= 20 &&
    view.getUint32(eocdOffset - 20, true) === ZIP64_EOCD_LOCATOR_SIGNATURE
  ) {
    return invalidResult(
      "ZIP64 archives exceeding standard 32-bit bounds are rejected for safety",
      "EXCEEDS_SIZE_LIMIT"
    );
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const diskEntries = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  if (
    diskNumber === ZIP64_U16_SENTINEL ||
    cdStartDisk === ZIP64_U16_SENTINEL ||
    diskEntries === ZIP64_U16_SENTINEL ||
    totalEntries === ZIP64_U16_SENTINEL ||
    centralDirSize === ZIP64_U32_SENTINEL ||
    centralDirOffset === ZIP64_U32_SENTINEL
  ) {
    return invalidResult(
      "ZIP64 archives exceeding standard 32-bit bounds are rejected for safety",
      "EXCEEDS_SIZE_LIMIT"
    );
  }

  if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    return invalidResult(
      "Multi-disk ZIP archives are rejected for safety",
      "CORRUPTED_FILE"
    );
  }

  if (totalEntries > limits.maxEntries) {
    return invalidResult(
      `Archive contains ${totalEntries} entries, exceeding maximum of ${limits.maxEntries}`,
      "EXCEEDS_SIZE_LIMIT"
    );
  }

  if (centralDirOffset + centralDirSize !== eocdOffset) {
    return invalidResult(
      "Invalid ZIP archive: Central Directory bounds do not match EOCD offset",
      "CORRUPTED_FILE"
    );
  }

  if (totalEntries === 0) {
    if (centralDirSize !== 0 || centralDirOffset !== 0 || eocdOffset !== 0) {
      return invalidResult(
        "Invalid ZIP archive: empty archive contains unexpected unindexed data",
        "CORRUPTED_FILE"
      );
    }
    return {
      valid: true,
      entries: [],
      entryCount: 0,
      totalCompressedBytes: 0,
      totalUncompressedBytes: 0,
    };
  }

  if (startSig !== LOCAL_FILE_HEADER_SIGNATURE) {
    return invalidResult(
      "Invalid ZIP archive: non-empty archive must start with a Local File Header",
      "CORRUPTED_FILE"
    );
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ZipEntryMetadata[] = [];
  const entryRanges: Array<[number, number]> = [];
  let cursor = centralDirOffset;
  const cdEnd = centralDirOffset + centralDirSize;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;
  let minLocalHeaderOffset = Number.POSITIVE_INFINITY;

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

    const cdFlags = view.getUint16(cursor + 8, true);
    const cdMethod = view.getUint16(cursor + 10, true);
    const cdCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLength = view.getUint16(cursor + 28, true);
    const extraFieldLength = view.getUint16(cursor + 30, true);
    const fileCommentLength = view.getUint16(cursor + 32, true);
    const diskNumberStart = view.getUint16(cursor + 34, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    if (diskNumberStart === ZIP64_U16_SENTINEL) {
      return invalidResult(
        "ZIP64 multi-disk entry is rejected for safety",
        "EXCEEDS_SIZE_LIMIT"
      );
    }
    if (diskNumberStart !== 0) {
      return invalidResult(
        "Multi-disk ZIP entry is rejected for safety",
        "CORRUPTED_FILE"
      );
    }

    if (
      compressedSize === ZIP64_U32_SENTINEL ||
      uncompressedSize === ZIP64_U32_SENTINEL ||
      localHeaderOffset === ZIP64_U32_SENTINEL
    ) {
      return invalidResult(
        "ZIP64 entry exceeding 4 GiB is rejected for safety",
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    if ((cdFlags & 0x0001) !== 0) {
      return invalidResult(
        "Encrypted ZIP entries are not supported",
        "COPY_PROTECTED"
      );
    }

    if (cdMethod !== COMPRESSION_STORED && cdMethod !== COMPRESSION_DEFLATE) {
      return invalidResult(
        `Unsupported ZIP compression method (${cdMethod})`,
        "CORRUPTED_FILE"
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

    // Check declared size and compression-ratio limits before inspecting payload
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

    if (totalUncompressedBytes + uncompressedSize > limits.maxTotalUncompressedBytes) {
      return invalidResult(
        `ZIP total uncompressed size (${totalUncompressedBytes + uncompressedSize} bytes) exceeds limit (${limits.maxTotalUncompressedBytes} bytes)`,
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    // Validate Local File Header against Central Directory entry
    if (localHeaderOffset + 30 > centralDirOffset) {
      return invalidResult(
        `Invalid ZIP archive: Local File Header out of bounds for "${normalizedName}"`,
        "CORRUPTED_FILE"
      );
    }

    if (view.getUint32(localHeaderOffset, true) !== LOCAL_FILE_HEADER_SIGNATURE) {
      return invalidResult(
        `Invalid ZIP archive: corrupt Local File Header signature for "${normalizedName}"`,
        "CORRUPTED_FILE"
      );
    }

    const lfhFlags = view.getUint16(localHeaderOffset + 6, true);
    const lfhMethod = view.getUint16(localHeaderOffset + 8, true);
    const lfhCrc = view.getUint32(localHeaderOffset + 14, true);
    const lfhCompSize = view.getUint32(localHeaderOffset + 18, true);
    const lfhUncompSize = view.getUint32(localHeaderOffset + 22, true);
    const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);

    if (lfhMethod !== cdMethod) {
      return invalidResult(
        `ZIP compression method mismatch between Local and Central headers for "${normalizedName}"`,
        "CORRUPTED_FILE"
      );
    }

    const cdHasDataDescriptor = (cdFlags & 0x0008) !== 0;
    const lfhHasDataDescriptor = (lfhFlags & 0x0008) !== 0;
    if (cdHasDataDescriptor !== lfhHasDataDescriptor) {
      return invalidResult(
        `ZIP data descriptor flag mismatch between Local and Central headers for "${normalizedName}"`,
        "CORRUPTED_FILE"
      );
    }

    if (!lfhHasDataDescriptor) {
      if (
        lfhCompSize !== compressedSize ||
        lfhUncompSize !== uncompressedSize ||
        lfhCrc !== cdCrc
      ) {
        return invalidResult(
          `ZIP Local File Header metadata mismatch for "${normalizedName}"`,
          "CORRUPTED_FILE"
        );
      }
    } else {
      const lfhZeroed = lfhCompSize === 0 && lfhUncompSize === 0 && lfhCrc === 0;
      const lfhMatches =
        lfhCompSize === compressedSize &&
        lfhUncompSize === uncompressedSize &&
        lfhCrc === cdCrc;
      if (!lfhZeroed && !lfhMatches) {
        return invalidResult(
          `ZIP data-descriptor Local File Header size mismatch for "${normalizedName}"`,
          "CORRUPTED_FILE"
        );
      }
    }

    if (
      lfhNameLen !== fileNameLength ||
      localHeaderOffset + 30 + lfhNameLen + lfhExtraLen > centralDirOffset ||
      !bytesEqualSlice(data, localHeaderOffset + 30, nameStart, fileNameLength)
    ) {
      return invalidResult(
        `ZIP filename mismatch between Local and Central headers for "${normalizedName}"`,
        "CORRUPTED_FILE"
      );
    }

    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralDirOffset) {
      return invalidResult(
        `ZIP entry payload extends past Central Directory for "${normalizedName}"`,
        "CORRUPTED_FILE"
      );
    }

    // Verify ACTUAL decompressed byte count against BOTH safety caps AND declared size
    const remainingTotalBudget = limits.maxTotalUncompressedBytes - totalUncompressedBytes;
    const hardEntryLimit = Math.min(limits.maxEntryUncompressedBytes, remainingTotalBudget);
    let actualUncompressedBytes: number;

    if (cdMethod === COMPRESSION_STORED) {
      if (compressedSize > hardEntryLimit) {
        return invalidResult(
          `Stored ZIP entry "${normalizedName}" exceeds uncompressed size limit`,
          "EXCEEDS_SIZE_LIMIT"
        );
      }
      if (compressedSize !== uncompressedSize) {
        return invalidResult(
          `Stored ZIP entry "${normalizedName}" compressed (${compressedSize}) and uncompressed (${uncompressedSize}) sizes differ`,
          "CORRUPTED_FILE"
        );
      }
      actualUncompressedBytes = compressedSize;
    } else {
      // Bound incremental inflation at min(hardEntryLimit, uncompressedSize) so spoofed
      // Central Directory sizes (e.g., uncompressedSize=10 hiding a 60 MiB bomb) abort
      // immediately after 11 bytes with O(1) memory!
      const streamCap = Math.min(hardEntryLimit, uncompressedSize);
      const measured = measureDeflateRawBounded(data, dataStart, dataEnd, streamCap);
      if (measured.status === "exceeded") {
        return invalidResult(
          `ZIP entry "${normalizedName}" actual decompressed stream exceeds declared/safe limit (${streamCap} bytes)`,
          "EXCEEDS_SIZE_LIMIT"
        );
      }
      if (measured.status === "corrupt") {
        return invalidResult(
          `Corrupt Deflate stream in ZIP entry "${normalizedName}": ${measured.reason}`,
          "CORRUPTED_FILE"
        );
      }
      if (measured.inflatedBytes !== uncompressedSize) {
        return invalidResult(
          `ZIP entry "${normalizedName}" actual uncompressed size (${measured.inflatedBytes} bytes) does not match Central Directory (${uncompressedSize} bytes)`,
          "CORRUPTED_FILE"
        );
      }
      actualUncompressedBytes = measured.inflatedBytes;
    }

    if (actualUncompressedBytes > limits.maxEntryUncompressedBytes) {
      return invalidResult(
        `ZIP entry "${normalizedName}" actual uncompressed size (${actualUncompressedBytes} bytes) exceeds limit (${limits.maxEntryUncompressedBytes} bytes)`,
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    if (actualUncompressedBytes >= limits.ratioCheckMinBytes) {
      if (
        compressedSize === 0 ||
        actualUncompressedBytes / compressedSize > limits.maxCompressionRatio
      ) {
        return invalidResult(
          `Suspicious ZIP compression ratio detected for "${normalizedName}" (${actualUncompressedBytes} / ${compressedSize})`,
          "EXCEEDS_SIZE_LIMIT"
        );
      }
    }

    totalCompressedBytes += compressedSize;
    totalUncompressedBytes += actualUncompressedBytes;

    if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
      return invalidResult(
        `ZIP total uncompressed size (${totalUncompressedBytes} bytes) exceeds limit (${limits.maxTotalUncompressedBytes} bytes)`,
        "EXCEEDS_SIZE_LIMIT"
      );
    }

    if (localHeaderOffset < minLocalHeaderOffset) {
      minLocalHeaderOffset = localHeaderOffset;
    }
    entryRanges.push([localHeaderOffset, dataEnd]);

    entries.push({
      name: normalizedName,
      compressedSize,
      uncompressedSize: actualUncompressedBytes,
      isDirectory: normalizedName.endsWith("/"),
    });

    cursor = nextCursor;
  }

  // Ensure Central Directory was consumed completely (no hidden trailing entries)
  if (cursor !== cdEnd) {
    return invalidResult(
      "Invalid ZIP archive: unparsed trailing bytes in Central Directory",
      "CORRUPTED_FILE"
    );
  }

  // Ensure first Local File Header starts cleanly at byte 0 (no SFX preamble)
  if (minLocalHeaderOffset !== 0) {
    return invalidResult(
      "Invalid ZIP archive: first Local File Header does not start at offset 0",
      "CORRUPTED_FILE"
    );
  }

  // Reject overlapping entry payload ranges (blocks overlapping-file ZIP bombs)
  if (entryRanges.length > 1) {
    entryRanges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < entryRanges.length; i++) {
      if (entryRanges[i]![0] < entryRanges[i - 1]![1]) {
        return invalidResult(
          "Invalid ZIP archive: overlapping entry payloads detected",
          "EXCEEDS_SIZE_LIMIT"
        );
      }
    }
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
 * Assert that a ZIP archive passes all structural, zip-slip, SFX-preamble,
 * and streaming decompression ZIP-bomb safety limits.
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

export interface ZipStreamHelper {
  on(event: "data", cb: (chunk: Uint8Array) => void): ZipStreamHelper;
  on(event: "error", cb: (err: Error) => void): ZipStreamHelper;
  on(event: "end", cb: () => void): ZipStreamHelper;
  pause(): ZipStreamHelper;
  resume(): ZipStreamHelper;
}

export interface StreamableZipEntry {
  async: (type: "string") => Promise<string>;
  internalStream?: (type: "uint8array") => ZipStreamHelper;
}

/**
 * Incrementally stream and UTF-8 decode a JSZip entry with a hard per-entry and
 * remaining-archive byte cap, pausing and aborting immediately mid-stream upon cap breach.
 */
export async function readZipEntryTextBounded(
  entry: StreamableZipEntry,
  maxEntryBytes: number,
  remainingTotalBytes: number
): Promise<{ text: string; bytes: number }> {
  const byteLimit = Math.max(0, Math.min(maxEntryBytes, remainingTotalBytes));

  if (typeof entry.internalStream === "function") {
    return new Promise((resolve, reject) => {
      const decoder = new TextDecoder("utf-8", { fatal: false });
      const parts: string[] = [];
      let totalBytes = 0;
      let settled = false;
      const stream = entry.internalStream!("uint8array");

      stream
        .on("data", (chunk: Uint8Array) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > byteLimit) {
            settled = true;
            stream.pause();
            reject(
              new FlatpackError(
                `ZIP entry decompressed stream exceeds byte limit (${byteLimit} bytes)`,
                "EXCEEDS_SIZE_LIMIT",
                "error"
              )
            );
            return;
          }
          parts.push(decoder.decode(chunk, { stream: true }));
        })
        .on("error", (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        })
        .on("end", () => {
          if (settled) return;
          settled = true;
          parts.push(decoder.decode());
          resolve({ text: parts.join(""), bytes: totalBytes });
        })
        .resume();
    });
  }

  const text = await entry.async("string");
  const bytes = utf8ByteLength(text);
  if (bytes > byteLimit) {
    throw new FlatpackError(
      `ZIP entry decompressed text exceeds byte limit (${byteLimit} bytes)`,
      "EXCEEDS_SIZE_LIMIT",
      "error"
    );
  }
  return { text, bytes };
}
