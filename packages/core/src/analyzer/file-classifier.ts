/**
 * File classification system
 * Categorizes files into processing tiers using canonical prototype-safe policy tables.
 */

import type { FileTier } from "../types/index.js";
import {
  FILE_EXTENSION_POLICY_ENTRIES,
  lookupExtensionPolicy,
  isBinaryUnsupportedExtension,
} from "../state/index.js";
import { getExtension } from "../utils/index.js";

/**
 * Result of file classification
 */
export interface ClassificationResult {
  /** Processing tier */
  tier: FileTier;
  /** Whether OCR is required */
  requiresOcr: boolean;
  /** Whether file can be processed */
  canProcess: boolean;
  /** Reason if cannot process */
  reason?: string;
  /** Suggested converter to use */
  converter?: string;
}

/**
 * Classify a file by its extension and properties.
 * Uses canonical Map/Set lookups (immune to Object.prototype keys like __proto__/constructor).
 */
export function classifyFile(
  path: string,
  size?: number,
  mimeType?: string
): ClassificationResult {
  const ext = getExtension(path).toLowerCase();

  // Check for binary/unsupported extensions first
  if (ext && isBinaryUnsupportedExtension(ext)) {
    return {
      tier: "unsupported",
      requiresOcr: false,
      canProcess: false,
      reason: `Binary file format (.${ext}) is not supported`,
    };
  }

  // Prototype-safe canonical policy lookup
  const policy = ext ? lookupExtensionPolicy(ext) : undefined;
  if (policy) {
    return {
      tier: policy.tier,
      requiresOcr: policy.tier === "ocr",
      canProcess: true,
      converter: policy.converter,
    };
  }

  // No extension
  if (!ext) {
    if (mimeType?.startsWith("text/")) {
      return {
        tier: "passthrough",
        requiresOcr: false,
        canProcess: true,
        converter: "text",
      };
    }

    return {
      tier: "unsupported",
      requiresOcr: false,
      canProcess: false,
      reason: "File has no extension and cannot be classified",
    };
  }

  // Unknown extension - try to treat as text if small enough
  if (size !== undefined && size >= 0 && size < 1024 * 1024) {
    return {
      tier: "passthrough",
      requiresOcr: false,
      canProcess: true,
      converter: "text",
      reason: "Unknown extension, attempting as text",
    };
  }

  return {
    tier: "unsupported",
    requiresOcr: false,
    canProcess: false,
    reason: `Unknown file extension: .${ext}`,
  };
}

/**
 * Check if a file extension is supported (prototype-safe).
 */
export function isExtensionSupported(ext: string): boolean {
  const normalized = ext.toLowerCase().replace(/^\./, "");
  if (!normalized) return false;
  return (
    lookupExtensionPolicy(normalized) !== undefined &&
    !isBinaryUnsupportedExtension(normalized)
  );
}

/**
 * Get all supported extensions
 */
export function getSupportedExtensions(): string[] {
  return FILE_EXTENSION_POLICY_ENTRIES.map((entry) => entry.extension);
}

/**
 * Get extensions by tier
 */
export function getExtensionsByTier(tier: FileTier): string[] {
  if (tier === "unsupported") {
    return [];
  }
  return FILE_EXTENSION_POLICY_ENTRIES.filter((entry) => entry.tier === tier).map(
    (entry) => entry.extension
  );
}
