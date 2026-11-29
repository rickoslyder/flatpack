/**
 * File extension mappings and classification
 * Derived directly from canonical extension policy tables (null-prototype maps
 * to prevent Object.prototype lookups on untrusted extension strings).
 */

import type { FileTier } from "../types/index.js";
import {
  FILE_EXTENSION_POLICY_ENTRIES,
  BINARY_UNSUPPORTED_EXTENSIONS,
} from "../state/index.js";

function createNullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

const extensionTierMap = createNullProtoRecord<FileTier>();
const extensionLanguageMap = createNullProtoRecord<string>();
const codeExtensions = new Set<string>();
const dataExtensions = new Set<string>();

for (const entry of FILE_EXTENSION_POLICY_ENTRIES) {
  extensionTierMap[entry.extension] = entry.tier;
  if (entry.isCode) {
    codeExtensions.add(entry.extension);
  }
  if (entry.isData) {
    dataExtensions.add(entry.extension);
  }
  if (entry.language) {
    extensionLanguageMap[entry.extension] = entry.language;
  }
}

/** Mapping of extensions to their processing tier (null-prototype safe) */
export const EXTENSION_TIER_MAP: Record<string, FileTier> = extensionTierMap;

/** Extensions that are code files (for syntax highlighting hints) */
export const CODE_EXTENSIONS: Set<string> = codeExtensions;

/** Language hints for code block syntax highlighting (null-prototype safe) */
export const EXTENSION_LANGUAGE_MAP: Record<string, string> = extensionLanguageMap;

/** Data format extensions (for special handling) */
export const DATA_EXTENSIONS: Set<string> = dataExtensions;

/** Binary/unsupported extensions */
export const BINARY_EXTENSIONS: Set<string> = new Set(BINARY_UNSUPPORTED_EXTENSIONS);
