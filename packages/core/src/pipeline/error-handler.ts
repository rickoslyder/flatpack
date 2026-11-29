/**
 * Error handling and recovery
 * Enforces canonical ERROR_POLICY_TABLE (single source of truth).
 */

import type {
  FlatpackError,
  FlatpackErrorCode,
  ErrorSeverity,
  ErrorAction,
  ProcessingError,
  ErrorContext,
} from "../types/index.js";
import { getErrorPolicy } from "../state/index.js";

/**
 * Normalize an error to ProcessingError format using canonical ERROR_POLICY_TABLE.
 */
export function normalizeError(
  error: unknown,
  filePath?: string
): ProcessingError {
  if (error instanceof Error) {
    if ("code" in error && "severity" in error) {
      const flatpackError = error as FlatpackError;
      const policy = getErrorPolicy(flatpackError.code);
      return {
        code: flatpackError.code,
        message: flatpackError.message,
        severity: flatpackError.severity,
        filePath: flatpackError.filePath || filePath,
        stack: flatpackError.stack,
        timestamp: new Date(),
        recoverable: policy.recoverable,
        suggestedActions: [...policy.suggestedActions],
      };
    }

    const inferredCode = inferErrorCode(error);
    const policy = getErrorPolicy(inferredCode);
    return {
      code: inferredCode,
      message: error.message,
      severity: policy.defaultSeverity,
      filePath,
      stack: error.stack,
      timestamp: new Date(),
      recoverable: policy.recoverable,
      suggestedActions: [...policy.suggestedActions],
    };
  }

  const fallbackPolicy = getErrorPolicy("UNKNOWN");
  return {
    code: "UNKNOWN",
    message: String(error),
    severity: fallbackPolicy.defaultSeverity,
    filePath,
    timestamp: new Date(),
    recoverable: fallbackPolicy.recoverable,
    suggestedActions: [...fallbackPolicy.suggestedActions],
  };
}

/**
 * Infer error code from error message
 */
function inferErrorCode(error: Error): FlatpackErrorCode {
  const message = error.message.toLowerCase();

  if (message.includes("not found") || message.includes("enoent")) {
    return "FILE_NOT_FOUND";
  }
  if (message.includes("permission") || message.includes("eacces")) {
    return "PERMISSION_DENIED";
  }
  if (message.includes("disk full") || message.includes("enospc")) {
    return "DISK_FULL";
  }
  if (message.includes("path too long") || message.includes("enametoolong")) {
    return "PATH_TOO_LONG";
  }
  if (message.includes("protected") || message.includes("encrypted")) {
    return "COPY_PROTECTED";
  }
  if (message.includes("corrupt")) {
    return "CORRUPTED_FILE";
  }
  if (message.includes("encoding")) {
    return "ENCODING_ERROR";
  }
  if (message.includes("conversion") || message.includes("convert")) {
    return "CONVERSION_FAILED";
  }
  if (message.includes("ocr")) {
    return "OCR_FAILED";
  }
  if (message.includes("timeout")) {
    return "TIMEOUT";
  }
  if (message.includes("memory") || message.includes("heap")) {
    return "OUT_OF_MEMORY";
  }

  return "UNKNOWN";
}

/**
 * Check if an error is recoverable (canonical table lookup).
 */
export function isRecoverable(code: FlatpackErrorCode): boolean {
  return getErrorPolicy(code).recoverable;
}

/**
 * Get suggested actions for an error (canonical table lookup).
 */
export function getSuggestedActions(code: FlatpackErrorCode): ErrorAction[] {
  return [...getErrorPolicy(code).suggestedActions];
}

/**
 * Create error context for UI display
 */
export function createErrorContext(
  error: ProcessingError,
  progress?: number,
  currentFile?: string
): ErrorContext {
  return {
    error,
    currentFile: currentFile || error.filePath,
    progress,
    actions: error.suggestedActions,
  };
}

/**
 * Error collector for batch processing
 */
export class ErrorCollector {
  private errors: ProcessingError[] = [];
  private maxErrors: number;

  constructor(maxErrors: number = 100) {
    this.maxErrors = Math.max(1, Math.floor(maxErrors));
  }

  add(error: unknown, filePath?: string): void {
    if (this.errors.length >= this.maxErrors) {
      return;
    }
    this.errors.push(normalizeError(error, filePath));
  }

  getAll(): ProcessingError[] {
    return [...this.errors];
  }

  getBySeverity(severity: ErrorSeverity): ProcessingError[] {
    return this.errors.filter((e) => e.severity === severity);
  }

  get count(): number {
    return this.errors.length;
  }

  hasCritical(): boolean {
    return this.errors.some((e) => e.severity === "critical");
  }

  shouldAbort(): boolean {
    return this.errors.some((e) => !e.recoverable);
  }

  clear(): void {
    this.errors = [];
  }

  getSummary(): {
    total: number;
    byCode: Record<string, number>;
    bySeverity: Record<string, number>;
    recoverable: number;
    unrecoverable: number;
  } {
    const codeCounts = new Map<string, number>();
    const severityCounts = new Map<string, number>();
    let recoverable = 0;
    let unrecoverable = 0;

    for (const error of this.errors) {
      codeCounts.set(error.code, (codeCounts.get(error.code) ?? 0) + 1);
      severityCounts.set(error.severity, (severityCounts.get(error.severity) ?? 0) + 1);

      if (error.recoverable) {
        recoverable++;
      } else {
        unrecoverable++;
      }
    }

    const byCode = Object.create(null) as Record<string, number>;
    for (const [k, v] of codeCounts) byCode[k] = v;

    const bySeverity = Object.create(null) as Record<string, number>;
    for (const [k, v] of severityCounts) bySeverity[k] = v;

    return {
      total: this.errors.length,
      byCode,
      bySeverity,
      recoverable,
      unrecoverable,
    };
  }
}

/**
 * Retry wrapper for operations with AbortSignal cancellation support.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number = 3,
  delayMs: number = 1000,
  signal?: AbortSignal
): Promise<T> {
  const attempts = Math.max(1, Math.floor(maxRetries));
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) {
      throw new Error("Processing aborted");
    }

    try {
      return await operation();
    } catch (error) {
      lastError = error;

      const normalized = normalizeError(error);
      if (!normalized.recoverable) {
        throw error;
      }

      if (attempt < attempts - 1) {
        await delayWithAbort(delayMs * (attempt + 1), signal);
      }
    }
  }

  throw lastError;
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Processing aborted"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Processing aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
