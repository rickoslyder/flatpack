/**
 * Glob pattern matching utility (Layer-0 pure primitive)
 * Linear-time Thompson NFA glob matcher: zero RegExp backtracking, immune to ReDoS
 * and malformed character-class regex crashes.
 */

import { normalizePath } from "./path-utils.js";

const MAX_PATTERN_LENGTH = 4096;
const MAX_BRACE_EXPANSIONS = 64;

type GlobToken =
  | { kind: "literal"; char: string }
  | { kind: "anyChar" } // ? (anything except /)
  | { kind: "star" } // * (zero or more non-/)
  | { kind: "globstar" } // ** (zero or more any char including /)
  | { kind: "globstarSlash" } // **/ (zero or more chars ending in /, or empty)
  | { kind: "charClass"; negated: boolean; chars: Set<string>; ranges: Array<[number, number]> };

interface CompiledAlternative {
  tokens: GlobToken[];
}

interface CompiledPattern {
  original: string;
  anchored: boolean;
  negated: boolean;
  alternatives: CompiledAlternative[];
}

/**
 * Glob matcher class for matching file paths against patterns in guaranteed
 * O(pattern_length * path_length) time with zero backtracking.
 */
export class GlobMatcher {
  private patterns: CompiledPattern[];

  constructor(patterns: string[]) {
    this.patterns = patterns.map((p) => compilePattern(p));
  }

  /**
   * Check if a path matches any of the patterns
   */
  matches(path: string): boolean {
    const normalizedPath = normalizePath(path).toLowerCase();

    for (const pattern of this.patterns) {
      if (matchesCompiledPattern(pattern, normalizedPath)) {
        return !pattern.negated;
      }
    }

    return false;
  }

  /**
   * Filter an array of paths, returning only those that match
   */
  filter(paths: string[]): string[] {
    return paths.filter((p) => this.matches(p));
  }

  /**
   * Filter an array of paths, returning only those that don't match
   */
  exclude(paths: string[]): string[] {
    return paths.filter((p) => !this.matches(p));
  }
}

/**
 * Expand simple non-nested brace groups `{a,b}` with a strict expansion cap
 * to prevent combinatorial brace bombs.
 */
function expandBraces(pattern: string): string[] {
  let results = [""];
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "{") {
      const closeIndex = pattern.indexOf("}", i + 1);
      if (closeIndex !== -1) {
        const options = pattern.slice(i + 1, closeIndex).split(",");
        const nextResults: string[] = [];
        for (const prefix of results) {
          for (const opt of options) {
            if (nextResults.length >= MAX_BRACE_EXPANSIONS) break;
            nextResults.push(prefix + opt);
          }
          if (nextResults.length >= MAX_BRACE_EXPANSIONS) break;
        }
        results = nextResults;
        i = closeIndex + 1;
        continue;
      }
    }

    for (let r = 0; r < results.length; r++) {
      results[r] = results[r]! + ch;
    }
    i++;
  }

  return results;
}

/**
 * Parse a glob string into linear NFA tokens.
 * Consecutive stars/globstars are collapsed to avoid redundant states.
 */
function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  const lower = pattern.toLowerCase();
  let i = 0;

  while (i < lower.length) {
    const ch = lower[i]!;

    if (ch === "*") {
      if (lower[i + 1] === "*") {
        // Consume any extra consecutive '*'
        let end = i + 2;
        while (end < lower.length && lower[end] === "*") {
          end++;
        }
        if (lower[end] === "/") {
          // **/ matches zero or more directories
          if (tokens[tokens.length - 1]?.kind !== "globstarSlash") {
            tokens.push({ kind: "globstarSlash" });
          }
          i = end + 1;
        } else {
          if (tokens[tokens.length - 1]?.kind !== "globstar") {
            tokens.push({ kind: "globstar" });
          }
          i = end;
        }
      } else {
        if (tokens[tokens.length - 1]?.kind !== "star") {
          tokens.push({ kind: "star" });
        }
        i++;
      }
      continue;
    }

    if (ch === "?") {
      tokens.push({ kind: "anyChar" });
      i++;
      continue;
    }

    if (ch === "[") {
      const closeIndex = lower.indexOf("]", i + 1);
      if (closeIndex === -1 || closeIndex === i + 1) {
        tokens.push({ kind: "literal", char: ch });
        i++;
        continue;
      }

      const rawClass = lower.slice(i + 1, closeIndex);
      let idx = 0;
      let negated = false;
      if (rawClass[0] === "!" || rawClass[0] === "^") {
        negated = true;
        idx = 1;
      }

      const chars = new Set<string>();
      const ranges: Array<[number, number]> = [];

      while (idx < rawClass.length) {
        const startChar = rawClass[idx]!;
        if (idx + 2 < rawClass.length && rawClass[idx + 1] === "-") {
          const endChar = rawClass[idx + 2]!;
          const startCode = startChar.charCodeAt(0);
          const endCode = endChar.charCodeAt(0);
          if (startCode <= endCode) {
            ranges.push([startCode, endCode]);
          } else {
            // Reversed range like [z-a]: treat literally without throwing
            chars.add(startChar);
            chars.add("-");
            chars.add(endChar);
          }
          idx += 3;
        } else {
          chars.add(startChar);
          idx += 1;
        }
      }

      tokens.push({ kind: "charClass", negated, chars, ranges });
      i = closeIndex + 1;
      continue;
    }

    tokens.push({ kind: "literal", char: ch });
    i++;
  }

  return tokens;
}

/**
 * Compile a glob pattern into bounded Thompson NFA alternatives.
 */
function compilePattern(pattern: string): CompiledPattern {
  let negated = false;
  let p = pattern.slice(0, MAX_PATTERN_LENGTH);

  if (p.startsWith("!")) {
    negated = true;
    p = p.slice(1);
  }

  p = normalizePath(p);

  const anchored = p.startsWith("/");
  if (anchored) {
    p = p.slice(1);
  }

  const expanded = expandBraces(p);
  const alternatives: CompiledAlternative[] = expanded.map((alt) => ({
    tokens: tokenizeGlob(alt),
  }));

  return {
    original: pattern,
    anchored,
    negated,
    alternatives,
  };
}

function matchesCharClass(
  token: Extract<GlobToken, { kind: "charClass" }>,
  ch: string
): boolean {
  if (ch === "/") return false;
  const code = ch.charCodeAt(0);
  let matched = token.chars.has(ch);
  if (!matched) {
    for (const [lo, hi] of token.ranges) {
      if (code >= lo && code <= hi) {
        matched = true;
        break;
      }
    }
  }
  return token.negated ? !matched : matched;
}

/**
 * Apply epsilon closure on NFA state array for zero-width wildcard tokens
 * (`star`, `globstar`, `globstarSlash`).
 */
function epsilonClose(states: Uint8Array, tokens: GlobToken[]): void {
  for (let s = 0; s < tokens.length; s++) {
    if (states[s] === 1) {
      const kind = tokens[s]!.kind;
      if (kind === "star" || kind === "globstar" || kind === "globstarSlash") {
        states[s + 1] = 1;
      }
    }
  }
}

/**
 * Run Thompson NFA simulation for one compiled token sequence against a lowercased path.
 * - If unanchored, matching can start at index 0 or immediately after any '/'.
 * - A match succeeds if the accept state is reached at end-of-string OR right before a '/'
 *   (matching directories and their contents, matching legacy globToRegex semantics).
 */
function runGlobNfa(tokens: GlobToken[], anchored: boolean, path: string): boolean {
  const numStates = tokens.length + 1;
  const acceptState = tokens.length;

  let current = new Uint8Array(numStates);
  let next = new Uint8Array(numStates);

  current[0] = 1;
  epsilonClose(current, tokens);

  if (path.length === 0) {
    return current[acceptState] === 1;
  }

  for (let i = 0; i < path.length; i++) {
    const ch = path[i]!;

    // Directory prefix acceptance: accepting right before '/' matches directory contents
    if (ch === "/" && current[acceptState] === 1) {
      return true;
    }

    next.fill(0);

    for (let s = 0; s < tokens.length; s++) {
      if (current[s] !== 1) continue;
      const tok = tokens[s]!;

      switch (tok.kind) {
        case "literal":
          if (ch === tok.char) {
            next[s + 1] = 1;
          }
          break;
        case "anyChar":
          if (ch !== "/") {
            next[s + 1] = 1;
          }
          break;
        case "charClass":
          if (matchesCharClass(tok, ch)) {
            next[s + 1] = 1;
          }
          break;
        case "star":
          if (ch !== "/") {
            next[s] = 1;
            next[s + 1] = 1;
          }
          break;
        case "globstar":
          next[s] = 1;
          next[s + 1] = 1;
          break;
        case "globstarSlash":
          // Stay in globstarSlash consuming any char; exit to s+1 upon consuming '/'
          next[s] = 1;
          if (ch === "/") {
            next[s + 1] = 1;
          }
          break;
      }
    }

    // Unanchored patterns may start matching right after any '/'
    if (!anchored && ch === "/") {
      next[0] = 1;
    }

    epsilonClose(next, tokens);

    // Swap buffers (zero per-character allocation)
    const tmp = current;
    current = next;
    next = tmp;
  }

  return current[acceptState] === 1;
}

function matchesCompiledPattern(pattern: CompiledPattern, normalizedPath: string): boolean {
  for (const alt of pattern.alternatives) {
    if (runGlobNfa(alt.tokens, pattern.anchored, normalizedPath)) {
      return true;
    }
  }
  return false;
}

/**
 * Create a matcher from a list of patterns
 */
export function createMatcher(patterns: string[]): GlobMatcher {
  return new GlobMatcher(patterns);
}

/**
 * Check if a path matches a single pattern
 */
export function matchesPattern(path: string, pattern: string): boolean {
  return new GlobMatcher([pattern]).matches(path);
}

/**
 * Check if a path matches any of the patterns
 */
export function matchesAny(path: string, patterns: string[]): boolean {
  return new GlobMatcher(patterns).matches(path);
}
