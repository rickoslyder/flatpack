/**
 * Naming resolver
 * Resolves filename collisions deterministically with case-insensitive uniqueness,
 * cross-platform sanitization, and 255-byte UTF-8 enforcement.
 */

import type { PathSeparator } from "../types/index.js";
import { PATH_SEPARATORS, PROCESSING_LIMITS } from "../constants/index.js";
import {
  getExtension,
  sanitizeOutputFilename,
  utf8ByteLength,
  truncateToUtf8Bytes,
} from "../utils/index.js";
import { isValidFilename } from "../processors/flattener.js";

/**
 * A naming collision
 */
export interface NamingCollision {
  /** Original proposed name */
  originalName: string;
  /** Files that collided */
  collidingPaths: string[];
  /** Resolved names for each path */
  resolvedNames: Map<string, string>;
}

/**
 * Result of naming resolution
 */
export interface NamingResult {
  /** Original path to final name mapping */
  nameMapping: Map<string, string>;
  /** Collisions that were resolved */
  collisions: NamingCollision[];
  /** Warning messages */
  warnings: string[];
}

function buildLowercaseSet(names: ReadonlySet<string>): Set<string> {
  const lower = new Set<string>();
  for (const name of names) {
    lower.add(name.toLowerCase());
  }
  return lower;
}

/**
 * Resolve naming collisions for a set of proposed names.
 * Uses a deterministic two-pass algorithm:
 * - Pass 1 reserves all primary (first) owners of each distinct proposed name (plus any reservedNames).
 * - Pass 2 assigns numeric suffixes to secondary colliding paths against the COMPLETE reserved set,
 *   preventing secondary collisions (e.g. a/foo.md + b/foo.md + c/foo_1.md -> foo.md, foo_2.md, foo_1.md).
 */
export function resolveNamingCollisions(
  proposedNames: Map<string, string>,
  separator: PathSeparator = "underscore",
  reservedNames?: ReadonlySet<string>
): NamingResult {
  const sep = PATH_SEPARATORS[separator];
  const nameMapping = new Map<string, string>();
  const collisions: NamingCollision[] = [];
  const warnings: string[] = [];

  // Sanitize all proposed names first and group by case-insensitive name
  const sanitizedByPath = new Map<string, string>();
  const byLowerName = new Map<string, string[]>();

  const sortedEntries = Array.from(proposedNames.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  );

  for (const [path, rawName] of sortedEntries) {
    const safeName = sanitizeOutputFilename(rawName, sep);
    sanitizedByPath.set(path, safeName);
    const lowerName = safeName.toLowerCase();
    const group = byLowerName.get(lowerName);
    if (group) {
      group.push(path);
    } else {
      byLowerName.set(lowerName, [path]);
    }
  }

  // Track all reserved names case-insensitively
  const usedNames = reservedNames ? buildLowercaseSet(reservedNames) : new Set<string>();

  const sortedGroups = Array.from(byLowerName.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  );

  // Pass 1: assign primary owner for every group that does not collide with reservedNames
  const deferredCollisions: Array<{
    originalName: string;
    paths: string[];
    primaryAssigned: boolean;
  }> = [];

  for (const [lowerName, paths] of sortedGroups) {
    const primaryPath = paths[0]!;
    const primaryName = sanitizedByPath.get(primaryPath)!;
    const blockedByReserved = usedNames.has(lowerName);

    if (!blockedByReserved) {
      nameMapping.set(primaryPath, primaryName);
      usedNames.add(lowerName);

      if (paths.length > 1) {
        deferredCollisions.push({
          originalName: primaryName,
          paths,
          primaryAssigned: true,
        });
      }
    } else {
      deferredCollisions.push({
        originalName: primaryName,
        paths,
        primaryAssigned: false,
      });
    }
  }

  // Pass 2: assign suffixed names for colliding / reserved-blocked paths against FULL usedNames set
  for (const item of deferredCollisions) {
    const collision: NamingCollision = {
      originalName: item.originalName,
      collidingPaths: [...item.paths],
      resolvedNames: new Map(),
    };

    for (let i = 0; i < item.paths.length; i++) {
      const path = item.paths[i]!;
      const originalName = sanitizedByPath.get(path)!;

      if (i === 0 && item.primaryAssigned) {
        collision.resolvedNames.set(path, originalName);
        continue;
      }

      const startIndex = item.primaryAssigned ? i : i + 1;
      const resolvedName = addNumericSuffix(originalName, startIndex, sep, usedNames);
      nameMapping.set(path, resolvedName);
      usedNames.add(resolvedName.toLowerCase());
      collision.resolvedNames.set(path, resolvedName);
    }

    collisions.push(collision);
    warnings.push(
      `Naming collision: ${item.paths.length} file(s) conflicted with "${collision.originalName}"`
    );
  }

  return { nameMapping, collisions, warnings };
}

/**
 * Add a numeric suffix to resolve collision while preserving UTF-8 <= 255 byte bound.
 */
function addNumericSuffix(
  name: string,
  index: number,
  separator: string,
  usedLowerNames: Set<string>
): string {
  const safeSep = separator === "-" ? "-" : "_";
  const safeName = sanitizeOutputFilename(name, safeSep);
  const ext = getExtension(safeName);
  const base = ext ? safeName.slice(0, -(ext.length + 1)) : safeName;
  const extension = ext ? `.${ext}` : "";

  let suffix = Math.max(1, index);
  let newName: string;

  do {
    const suffixText = `${safeSep}${suffix}`;
    const budget = Math.max(
      1,
      PROCESSING_LIMITS.MAX_FILENAME_BYTES -
        utf8ByteLength(suffixText) -
        utf8ByteLength(extension)
    );
    const trimmedBase = truncateToUtf8Bytes(base, budget).replace(/[\s.]+$/g, "") || "file";
    newName = `${trimmedBase}${suffixText}${extension}`;
    suffix++;
  } while (usedLowerNames.has(newName.toLowerCase()));

  return newName;
}

/**
 * Check if a name would collide with existing names (case-insensitive regardless of set casing).
 */
export function wouldCollide(
  name: string,
  existingNames: Set<string>
): boolean {
  const target = name.toLowerCase();
  if (existingNames.has(target)) {
    return true;
  }
  for (const existing of existingNames) {
    if (existing.toLowerCase() === target) {
      return true;
    }
  }
  return false;
}

/**
 * Generate a unique name (case-insensitive & byte-length safe).
 */
export function generateUniqueName(
  baseName: string,
  existingNames: Set<string>,
  separator: string = "_"
): string {
  const safeName = sanitizeOutputFilename(baseName, separator);
  const lowerExisting = buildLowercaseSet(existingNames);

  if (!lowerExisting.has(safeName.toLowerCase())) {
    return safeName;
  }

  return addNumericSuffix(safeName, 1, separator, lowerExisting);
}

/**
 * Validate a complete naming scheme
 */
export function validateNamingScheme(
  nameMapping: Map<string, string>
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const usedNames = new Set<string>();

  for (const [path, name] of nameMapping) {
    if (!name || name.trim().length === 0) {
      errors.push(`Empty name for path: ${path}`);
      continue;
    }

    const lowerName = name.toLowerCase();
    if (usedNames.has(lowerName)) {
      errors.push(`Duplicate name: ${name}`);
    }
    usedNames.add(lowerName);

    if (!isValidFilename(name)) {
      errors.push(`Invalid cross-platform filename: ${name.slice(0, 80)}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Create a collision-free naming scheme for chunked files.
 */
export function createChunkNamingScheme(
  baseName: string,
  chunkCount: number,
  existingNames: Set<string>,
  separator: string = "_"
): string[] {
  const safeSep = separator === "-" ? "-" : "_";
  const count = Math.max(1, Math.floor(chunkCount));
  const safeBaseName = sanitizeOutputFilename(baseName, safeSep);
  const ext = getExtension(safeBaseName);
  const base = ext ? safeBaseName.slice(0, -(ext.length + 1)) : safeBaseName;
  const extension = ext ? `.${ext}` : ".md";

  const padLength = String(count).length;
  const names: string[] = [];
  const tempUsed = buildLowercaseSet(existingNames);

  for (let i = 1; i <= count; i++) {
    const partNum = String(i).padStart(padLength, "0");
    const partTag = `${safeSep}Part${partNum}`;
    const budget = Math.max(
      1,
      PROCESSING_LIMITS.MAX_FILENAME_BYTES -
        utf8ByteLength(partTag) -
        utf8ByteLength(extension)
    );
    const trimmedBase = truncateToUtf8Bytes(base, budget).replace(/[\s.]+$/g, "") || "file";
    let name = `${trimmedBase}${partTag}${extension}`;

    if (tempUsed.has(name.toLowerCase())) {
      name = addNumericSuffix(name, 1, safeSep, tempUsed);
    }

    names.push(name);
    tempUsed.add(name.toLowerCase());
  }

  return names;
}
