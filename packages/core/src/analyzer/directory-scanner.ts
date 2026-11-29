/**
 * Directory scanning interface and types
 * Platform-specific implementations in desktop/web packages
 */

import type { ScannedFile } from "../types/index.js";
import { GlobMatcher, normalizePath } from "../utils/index.js";
import { DEFAULT_IGNORE_PATTERNS, PROCESSING_LIMITS } from "../constants/index.js";

/**
 * Options for directory scanning
 */
export interface ScanOptions {
  /** Custom ignore patterns (added to defaults) */
  ignorePatterns?: string[];
  /** Whether to include default ignore patterns */
  includeDefaultIgnores?: boolean;
  /** Maximum directory depth to scan */
  maxDepth?: number;
  /** Whether to follow symlinks */
  followSymlinks?: boolean;
  /** Callback for progress updates */
  onProgress?: (scanned: number, currentPath: string) => void;
  /** Abort signal for cancellation */
  signal?: AbortSignal;
}

/**
 * Result of directory scan
 */
export interface ScanResult {
  /** Root directory path */
  root: string;
  /** All scanned files (flat list) */
  files: ScannedFile[];
  /** File tree structure */
  tree: ScannedFile;
  /** Total files scanned */
  totalFiles: number;
  /** Total directories scanned */
  totalDirectories: number;
  /** Files that were ignored */
  ignoredCount: number;
  /** Scan duration in ms */
  duration: number;
}

/**
 * Abstract scanner interface - implemented by platform adapters
 */
export interface DirectoryScanner {
  /**
   * Scan a directory recursively
   */
  scan(path: string, options?: ScanOptions): Promise<ScanResult>;

  /**
   * Read file contents
   */
  readFile(path: string): Promise<Uint8Array>;

  /**
   * Check if path exists
   */
  exists(path: string): Promise<boolean>;

  /**
   * Get file stats
   */
  stat(path: string): Promise<{ size: number; modifiedAt: Date; isDirectory: boolean }>;
}

/**
 * Create a glob matcher for ignore patterns
 */
export function createIgnoreMatcher(options?: ScanOptions): GlobMatcher {
  const patterns: string[] = [];

  // Add default patterns if not disabled
  if (options?.includeDefaultIgnores !== false) {
    patterns.push(...DEFAULT_IGNORE_PATTERNS);
  }

  // Add custom patterns
  if (options?.ignorePatterns) {
    patterns.push(...options.ignorePatterns);
  }

  return new GlobMatcher(patterns);
}

/**
 * Get effective max depth (strictly bounded in [1, MAX_DIRECTORY_DEPTH]).
 */
export function getMaxDepth(options?: ScanOptions): number {
  const requested = options?.maxDepth;
  if (requested === undefined || !Number.isFinite(requested)) {
    return PROCESSING_LIMITS.MAX_DIRECTORY_DEPTH;
  }
  return Math.max(1, Math.min(Math.floor(requested), PROCESSING_LIMITS.MAX_DIRECTORY_DEPTH));
}

/**
 * Check if scan should be aborted
 */
export function shouldAbort(options?: ScanOptions): boolean {
  return options?.signal?.aborted ?? false;
}

/**
 * Convert a flat file list to a deterministic tree structure.
 * Drops unsafe "." / ".." path segments to prevent tree traversal corruption.
 */
export function buildFileTree(files: ScannedFile[], rootPath: string): ScannedFile {
  const root: ScannedFile = {
    path: rootPath,
    relativePath: "",
    name: rootPath.split(/[/\\]/).pop() || rootPath,
    extension: "",
    size: 0,
    modifiedAt: new Date(),
    isDirectory: true,
    children: [],
  };

  const pathMap = new Map<string, ScannedFile>();
  pathMap.set("", root);

  // Deterministic sort: depth ascending, then lexicographical path
  const sortedFiles = [...files].sort((a, b) => {
    const aNorm = normalizePath(a.relativePath);
    const bNorm = normalizePath(b.relativePath);
    const depthDiff = aNorm.split("/").length - bNorm.split("/").length;
    if (depthDiff !== 0) return depthDiff;
    return aNorm.localeCompare(bNorm);
  });

  for (const file of sortedFiles) {
    const parts = normalizePath(file.relativePath)
      .split("/")
      .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");

    if (parts.length === 0) continue;

    let currentPath = "";
    let parent = root;

    // Create intermediate directories if needed
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!;
      currentPath = currentPath ? `${currentPath}/${part}` : part;

      let dir = pathMap.get(currentPath);
      if (!dir) {
        dir = {
          path: `${rootPath}/${currentPath}`,
          relativePath: currentPath,
          name: part,
          extension: "",
          size: 0,
          modifiedAt: new Date(),
          isDirectory: true,
          children: [],
        };
        pathMap.set(currentPath, dir);
        parent.children = parent.children || [];
        parent.children.push(dir);
      }
      parent = dir;
    }

    const canonicalRel = parts.join("/");
    if (file.isDirectory && pathMap.has(canonicalRel)) {
      continue;
    }

    parent.children = parent.children || [];
    parent.children.push(file);
    pathMap.set(canonicalRel, file);
  }

  return root;
}

/**
 * Flatten a file tree to a list
 */
export function flattenFileTree(tree: ScannedFile): ScannedFile[] {
  const files: ScannedFile[] = [];

  function traverse(node: ScannedFile): void {
    if (!node.isDirectory) {
      files.push(node);
    }
    if (node.children) {
      for (const child of node.children) {
        traverse(child);
      }
    }
  }

  traverse(tree);
  return files;
}
