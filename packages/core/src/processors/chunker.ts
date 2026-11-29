/**
 * Semantic chunker
 * Splits oversized files at semantic boundaries with guaranteed termination
 * and strict forward progress on degenerate inputs (boundary-free prose,
 * giant whitespace-free tokens, zero/tiny maxWords, oversized overlapWords).
 */

import { PROCESSING_LIMITS } from "../constants/index.js";
import { countWords } from "../utils/index.js";

/**
 * Options for chunking
 */
export interface ChunkingOptions {
  /** Maximum words per chunk (strictly positive; clamped >= 1) */
  maxWords?: number;
  /** Overlap words between chunks (clamped to [0, floor(maxWords / 2)]) */
  overlapWords?: number;
  /** Minimum words for a chunk to be valid (clamped to [1, maxWords]) */
  minWords?: number;
  /** Maximum character length per chunk (handles giant whitespace-free tokens) */
  maxChars?: number;
}

/**
 * A chunk of content
 */
export interface Chunk {
  /** Chunk content */
  content: string;
  /** Word count */
  wordCount: number;
  /** Start offset in original content */
  startOffset: number;
  /** End offset in original content */
  endOffset: number;
  /** Part number (1-indexed) */
  partNumber: number;
  /** Whether this chunk has overlap from previous */
  hasOverlap: boolean;
}

/**
 * Result of chunking operation
 */
export interface ChunkResult {
  /** Generated chunks */
  chunks: Chunk[];
  /** Total parts */
  totalParts: number;
  /** Original word count */
  originalWordCount: number;
  /** Whether chunking was needed */
  wasChunked: boolean;
}

/**
 * A potential split boundary
 */
interface Boundary {
  /** Position in content */
  position: number;
  /** Type of boundary */
  type: BoundaryType;
  /** Priority (higher = better split point) */
  priority: number;
}

type BoundaryType = "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "hr" | "paragraph" | "blank" | "code";

interface WordSpan {
  start: number;
  end: number;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

/**
 * Split content into chunks at semantic boundaries with guaranteed termination.
 */
export function chunkContent(content: string, options?: ChunkingOptions): ChunkResult {
  const maxWords = normalizePositiveInt(
    options?.maxWords,
    PROCESSING_LIMITS.CHUNK_THRESHOLD
  );
  const rawOverlap =
    options?.overlapWords !== undefined && Number.isFinite(options.overlapWords)
      ? Math.max(0, Math.floor(options.overlapWords))
      : PROCESSING_LIMITS.CHUNK_OVERLAP_WORDS;
  // Strictly enforce overlapWords <= floor(maxWords / 2) so every step makes strict progress
  const overlapWords = maxWords <= 1 ? 0 : Math.min(rawOverlap, Math.floor(maxWords / 2));

  const rawMin = normalizePositiveInt(
    options?.minWords,
    PROCESSING_LIMITS.MIN_CHUNK_WORDS
  );
  const minWords = Math.min(rawMin, maxWords);

  const maxChars = normalizePositiveInt(
    options?.maxChars,
    PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK
  );

  const originalWordCount = countWords(content);

  // Check if chunking is needed (both word count AND character length must be within bounds)
  if (originalWordCount <= maxWords && content.length <= maxChars) {
    return {
      chunks: [
        {
          content,
          wordCount: originalWordCount,
          startOffset: 0,
          endOffset: content.length,
          partNumber: 1,
          hasOverlap: false,
        },
      ],
      totalParts: 1,
      originalWordCount,
      wasChunked: false,
    };
  }

  // Find semantic boundaries
  const boundaries = findSemanticBoundaries(content);

  // Split with strict forward progress guarantees
  const rawChunks = splitContentBounded(
    content,
    boundaries,
    maxWords,
    overlapWords,
    maxChars
  );

  // Merge small trailing chunks only when merge respects both maxWords and maxChars
  const merged = mergeSmallChunks(rawChunks, minWords, maxWords, maxChars);

  return {
    chunks: merged,
    totalParts: merged.length,
    originalWordCount,
    wasChunked: merged.length > 1,
  };
}

/**
 * Find semantic boundaries in content
 */
export function findSemanticBoundaries(content: string): Boundary[] {
  const boundaries: Boundary[] = [];
  const lines = content.split("\n");
  let position = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (/^#\s+/.test(trimmed)) {
      boundaries.push({ position, type: "h1", priority: 100 });
    } else if (/^##\s+/.test(trimmed)) {
      boundaries.push({ position, type: "h2", priority: 90 });
    } else if (/^###\s+/.test(trimmed)) {
      boundaries.push({ position, type: "h3", priority: 80 });
    } else if (/^#{4,6}\s+/.test(trimmed)) {
      boundaries.push({ position, type: "h4", priority: 70 });
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      boundaries.push({ position, type: "hr", priority: 85 });
    } else if (/^```/.test(trimmed)) {
      boundaries.push({ position, type: "code", priority: 50 });
    } else if (trimmed === "" && i > 0) {
      boundaries.push({ position, type: "blank", priority: 30 });
    }

    position += line.length + 1;
  }

  return boundaries;
}

/**
 * Collect word spans in O(N) time using RegExp.matchAll.
 */
function collectWordSpans(content: string): WordSpan[] {
  const spans: WordSpan[] = [];
  for (const match of content.matchAll(/[\p{L}\p{N}]+/gu)) {
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length });
  }
  return spans;
}

/**
 * Binary search: return first word index whose `start >= offset`.
 */
function firstWordIndexAtOrAfter(spans: WordSpan[], offset: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid]!.start < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Binary search: return highest-priority boundary in (minPos, maxPos],
 * breaking ties by choosing the latest boundary to maximize chunk fill.
 */
function findBestBoundaryInRange(
  boundaries: Boundary[],
  minPosExclusive: number,
  maxPosInclusive: number
): number | undefined {
  // Binary search for first boundary with position > minPosExclusive
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (boundaries[mid]!.position <= minPosExclusive) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  let bestPos: number | undefined;
  let bestPriority = -1;

  for (let i = lo; i < boundaries.length; i++) {
    const b = boundaries[i]!;
    if (b.position > maxPosInclusive) break;
    if (b.priority >= 30 && (b.priority > bestPriority || (b.priority === bestPriority && b.position > (bestPos ?? -1)))) {
      bestPriority = b.priority;
      bestPos = b.position;
    }
  }

  return bestPos;
}

/**
 * Adjust a character cut offset so we never split a UTF-16 surrogate pair.
 */
function safeCutOffset(content: string, start: number, proposedEnd: number): number {
  let end = Math.min(content.length, Math.max(start + 1, proposedEnd));
  if (end < content.length) {
    const prevCode = content.charCodeAt(end - 1);
    const nextCode = content.charCodeAt(end);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      if (end - 1 > start) {
        end -= 1;
      } else {
        end = Math.min(content.length, end + 1);
      }
    }
  }
  return end;
}

/**
 * Split content into bounded chunks with strict monotonic progress on every iteration.
 */
function splitContentBounded(
  content: string,
  boundaries: Boundary[],
  maxWords: number,
  overlapWords: number,
  maxChars: number
): Chunk[] {
  const sortedBoundaries = [...boundaries].sort((a, b) => a.position - b.position);
  const wordSpans = collectWordSpans(content);
  const chunks: Chunk[] = [];

  let chunkStart = 0;

  while (chunkStart < content.length) {
    // Remaining slice fits inside both word and character ceilings
    const startWordIdx = firstWordIndexAtOrAfter(wordSpans, chunkStart);
    const remainingWords = wordSpans.length - startWordIdx;
    const remainingChars = content.length - chunkStart;

    if (remainingWords <= maxWords && remainingChars <= maxChars) {
      const piece = content.slice(chunkStart, content.length);
      if (piece.trim().length > 0 || chunks.length === 0) {
        chunks.push(
          createChunk(content, chunkStart, content.length, chunks.length + 1, chunks.length > 0)
        );
      }
      break;
    }

    // Upper bound from character budget
    const charLimitPos = safeCutOffset(content, chunkStart, chunkStart + maxChars);

    // Upper bound from word budget
    let wordLimitPos = content.length;
    if (remainingWords > maxWords) {
      // End of the maxWords-th word starting from startWordIdx
      const lastAllowedWordIdx = startWordIdx + maxWords - 1;
      wordLimitPos = wordSpans[lastAllowedWordIdx]!.end;
    }

    // Tightest legal split position
    const hardLimitPos = Math.min(charLimitPos, wordLimitPos);

    let splitPoint: number;
    if (hardLimitPos <= chunkStart) {
      // Degenerate single giant token exceeding maxChars starting at chunkStart
      splitPoint = charLimitPos;
    } else {
      // Prefer a semantic boundary in the latter 60% of the window when available,
      // or any semantic boundary inside (chunkStart, hardLimitPos]
      const preferredMin = chunkStart + Math.floor((hardLimitPos - chunkStart) * 0.4);
      const preferredBoundary = findBestBoundaryInRange(
        sortedBoundaries,
        preferredMin,
        hardLimitPos
      );
      const anyBoundary =
        preferredBoundary ??
        findBestBoundaryInRange(sortedBoundaries, chunkStart, hardLimitPos);

      if (anyBoundary !== undefined && anyBoundary > chunkStart) {
        splitPoint = anyBoundary;
      } else {
        // Fallback: split cleanly at the last word boundary <= hardLimitPos, or hard char cut
        const endWordIdx = firstWordIndexAtOrAfter(wordSpans, hardLimitPos);
        if (endWordIdx > startWordIdx) {
          const prevWordEnd = wordSpans[endWordIdx - 1]!.end;
          splitPoint = prevWordEnd > chunkStart && prevWordEnd <= hardLimitPos
            ? prevWordEnd
            : safeCutOffset(content, chunkStart, hardLimitPos);
        } else {
          splitPoint = safeCutOffset(content, chunkStart, hardLimitPos);
        }
      }
    }

    // Guarantee strict forward progress on splitPoint
    if (splitPoint <= chunkStart) {
      splitPoint = safeCutOffset(content, chunkStart, chunkStart + maxChars);
    }

    chunks.push(
      createChunk(content, chunkStart, splitPoint, chunks.length + 1, chunks.length > 0)
    );

    if (splitPoint >= content.length) {
      break;
    }

    // Compute overlap start strictly > chunkStart (guaranteeing termination!)
    let nextStart = splitPoint;
    if (overlapWords > 0) {
      const splitWordIdx = firstWordIndexAtOrAfter(wordSpans, splitPoint);
      const overlapIdx = Math.max(startWordIdx + 1, splitWordIdx - overlapWords);
      if (overlapIdx < wordSpans.length && wordSpans[overlapIdx]!.start < splitPoint) {
        const candidateStart = wordSpans[overlapIdx]!.start;
        if (candidateStart > chunkStart) {
          nextStart = candidateStart;
        }
      }
    }

    // Skip leading whitespace only if we didn't back up for overlap
    if (nextStart === splitPoint) {
      while (nextStart < content.length && /\s/.test(content[nextStart]!)) {
        nextStart++;
      }
    }

    // Strict progress invariant: chunkStart MUST increase on every iteration
    chunkStart = Math.max(chunkStart + 1, nextStart);
  }

  return chunks;
}

/**
 * Create a chunk object
 */
function createChunk(
  content: string,
  start: number,
  end: number,
  partNumber: number,
  hasOverlap: boolean
): Chunk {
  const slice = content.slice(start, end).trim();
  return {
    content: slice,
    wordCount: countWords(slice),
    startOffset: start,
    endOffset: end,
    partNumber,
    hasOverlap,
  };
}

/**
 * Merge small chunks ONLY when doing so respects both maxWords and maxChars.
 */
function mergeSmallChunks(
  chunks: Chunk[],
  minWords: number,
  maxWords: number,
  maxChars: number
): Chunk[] {
  if (chunks.length <= 1) return chunks;

  const result: Chunk[] = [];

  for (const chunk of chunks) {
    if (result.length === 0) {
      result.push({ ...chunk });
      continue;
    }

    const lastChunk = result[result.length - 1]!;
    const shouldTryMerge = lastChunk.wordCount < minWords || chunk.wordCount < minWords;

    if (shouldTryMerge) {
      const candidateContent = `${lastChunk.content}\n\n${chunk.content}`;
      const candidateWords = countWords(candidateContent);
      if (candidateWords <= maxWords && candidateContent.length <= maxChars) {
        lastChunk.content = candidateContent;
        lastChunk.wordCount = candidateWords;
        lastChunk.endOffset = chunk.endOffset;
        continue;
      }
    }

    result.push({ ...chunk });
  }

  // Renumber parts sequentially starting at 1
  for (let i = 0; i < result.length; i++) {
    result[i]!.partNumber = i + 1;
    result[i]!.hasOverlap = i > 0 ? result[i]!.hasOverlap : false;
  }

  return result;
}

/**
 * Check if content needs chunking
 */
export function needsChunking(
  content: string,
  maxWords?: number,
  maxChars?: number
): boolean {
  const wordLimit = normalizePositiveInt(maxWords, PROCESSING_LIMITS.CHUNK_THRESHOLD);
  const charLimit = normalizePositiveInt(maxChars, PROCESSING_LIMITS.MAX_CHARS_PER_CHUNK);
  return countWords(content) > wordLimit || content.length > charLimit;
}

/**
 * Estimate number of chunks needed
 */
export function estimateChunkCount(wordCount: number, maxWords?: number): number {
  const limit = normalizePositiveInt(maxWords, PROCESSING_LIMITS.CHUNK_THRESHOLD);
  if (!Number.isFinite(wordCount) || wordCount <= limit) return 1;
  return Math.max(1, Math.ceil(wordCount / (limit * 0.9)));
}
