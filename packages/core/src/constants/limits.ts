/**
 * NotebookLM and processing limits
 * Derived directly from canonical state tables (single source of truth).
 */

import type { NotebookTier, TierLimits } from "../types/index.js";
import {
  CANONICAL_TIER_LIMITS,
  CANONICAL_PROCESSING_LIMITS,
} from "../state/index.js";

/** NotebookLM tier limits */
export const TIER_LIMITS: Record<NotebookTier, TierLimits> = {
  free: { ...CANONICAL_TIER_LIMITS.free },
  pro: { ...CANONICAL_TIER_LIMITS.pro },
};

/** Processing thresholds */
export const PROCESSING_LIMITS = CANONICAL_PROCESSING_LIMITS;

/** Warning thresholds */
export const WARNING_THRESHOLDS = {
  /** Percentage of tier limit to show warning */
  TIER_USAGE_WARNING: 0.8,
  /** Percentage of tier limit to show critical warning */
  TIER_USAGE_CRITICAL: 0.95,
  /** Number of OCR files to trigger slow processing warning */
  OCR_FILES_WARNING: 10,
  /** Bundle depth to trigger deep nesting warning */
  DEEP_NESTING_DEPTH: 5,
} as const;
