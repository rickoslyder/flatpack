/**
 * Processing store
 * Manages real-time processing state and progress with:
 * - Canonical PipelineStage state-machine transition enforcement
 * - Monotonic runGeneration token to reject stale async updates
 * - Guaranteed AbortController teardown on restart, cancel, and reset
 */

import { create } from "zustand";
import {
  canTransitionPipelineStage,
  isPipelineStageActive,
  isPipelineStageTerminal,
  type ProcessingError,
  type FileAction,
  type PipelineStage,
} from "@flatpack/core";

/**
 * Processing phase (canonical PipelineStage)
 */
export type ProcessingPhase = PipelineStage;

/**
 * File processing status
 */
export interface FileStatus {
  path: string;
  name: string;
  action: FileAction;
  status: "pending" | "processing" | "complete" | "error";
  progress?: number;
  error?: string;
}

/**
 * Processing statistics
 */
export interface ProcessingStats {
  filesProcessed: number;
  filesTotal: number;
  bytesProcessed: number;
  bytesTotal: number;
  wordsProcessed: number;
  wordsTotal: number;
  errorsCount: number;
  startTime: Date | null;
  endTime: Date | null;
}

/**
 * Processing state
 */
export interface ProcessingState {
  /** Current phase */
  phase: ProcessingPhase;
  /** Monotonic run generation (incremented on every start/cancel/reset) */
  runGeneration: number;
  /** Overall progress (0-100) */
  progress: number;
  /** Current file being processed */
  currentFile: string | null;
  /** Current phase message */
  message: string;
  /** Detailed file statuses */
  fileStatuses: Map<string, FileStatus>;
  /** Processing errors */
  errors: ProcessingError[];
  /** Statistics */
  stats: ProcessingStats;
  /** Abort controller */
  abortController: AbortController | null;

  /** Start processing (aborts any prior run and increments runGeneration) */
  startProcessing: () => AbortController;
  /** Update phase (enforces canonical transitions and optional generation guard) */
  setPhase: (phase: ProcessingPhase, message?: string, expectedGeneration?: number) => boolean;
  /** Update progress (drops updates from stale generations or terminal states) */
  setProgress: (progress: number, currentFile?: string, expectedGeneration?: number) => void;
  /** Update file status (drops updates from stale generations) */
  setFileStatus: (
    path: string,
    status: Partial<FileStatus>,
    expectedGeneration?: number
  ) => void;
  /** Add error (drops updates from stale generations) */
  addError: (error: ProcessingError, expectedGeneration?: number) => void;
  /** Update stats (drops updates from stale generations) */
  updateStats: (stats: Partial<ProcessingStats>, expectedGeneration?: number) => void;
  /** Cancel processing (aborts signal and invalidates current runGeneration) */
  cancel: () => void;
  /** Complete processing (enforces canonical transitions and optional generation guard) */
  complete: (success: boolean, expectedGeneration?: number) => boolean;
  /** Reset (aborts any active run and increments runGeneration) */
  reset: () => void;
}

const initialStats: ProcessingStats = {
  filesProcessed: 0,
  filesTotal: 0,
  bytesProcessed: 0,
  bytesTotal: 0,
  wordsProcessed: 0,
  wordsTotal: 0,
  errorsCount: 0,
  startTime: null,
  endTime: null,
};

function isStaleGeneration(current: number, expected?: number): boolean {
  return expected !== undefined && expected !== current;
}

/**
 * Processing store
 */
export const useProcessingStore = create<ProcessingState>((set, get) => ({
  phase: "idle",
  runGeneration: 0,
  progress: 0,
  currentFile: null,
  message: "",
  fileStatuses: new Map(),
  errors: [],
  stats: initialStats,
  abortController: null,

  startProcessing: () => {
    const prev = get();
    prev.abortController?.abort();

    const controller = new AbortController();
    const nextGeneration = prev.runGeneration + 1;

    set({
      phase: "scanning",
      runGeneration: nextGeneration,
      progress: 0,
      currentFile: null,
      message: "Starting...",
      fileStatuses: new Map(),
      errors: [],
      stats: { ...initialStats, startTime: new Date() },
      abortController: controller,
    });
    return controller;
  },

  setPhase: (phase, message, expectedGeneration) => {
    const state = get();
    if (isStaleGeneration(state.runGeneration, expectedGeneration)) {
      return false;
    }
    if (phase === state.phase) {
      if (isPipelineStageTerminal(state.phase)) {
        return false;
      }
    } else if (!canTransitionPipelineStage(state.phase, phase)) {
      return false;
    }

    set({
      phase,
      message: message || getPhaseMessage(phase),
      progress: phase === state.phase ? state.progress : 0,
    });
    return true;
  },

  setProgress: (progress, currentFile, expectedGeneration) =>
    set((state) => {
      if (
        isStaleGeneration(state.runGeneration, expectedGeneration) ||
        isPipelineStageTerminal(state.phase)
      ) {
        return state;
      }
      const clampedProgress = Math.max(0, Math.min(100, progress));
      return {
        progress: clampedProgress,
        currentFile: currentFile ?? state.currentFile,
      };
    }),

  setFileStatus: (path, status, expectedGeneration) =>
    set((state) => {
      if (
        isStaleGeneration(state.runGeneration, expectedGeneration) ||
        isPipelineStageTerminal(state.phase)
      ) {
        return state;
      }
      const newStatuses = new Map(state.fileStatuses);
      const existing = newStatuses.get(path);
      newStatuses.set(path, { ...existing, ...status, path } as FileStatus);
      return { fileStatuses: newStatuses };
    }),

  addError: (error, expectedGeneration) =>
    set((state) => {
      if (
        isStaleGeneration(state.runGeneration, expectedGeneration) ||
        isPipelineStageTerminal(state.phase)
      ) {
        return state;
      }
      return {
        errors: [...state.errors, error],
        stats: {
          ...state.stats,
          errorsCount: state.stats.errorsCount + 1,
        },
      };
    }),

  updateStats: (stats, expectedGeneration) =>
    set((state) => {
      if (
        isStaleGeneration(state.runGeneration, expectedGeneration) ||
        isPipelineStageTerminal(state.phase)
      ) {
        return state;
      }
      return {
        stats: { ...state.stats, ...stats },
      };
    }),

  cancel: () => {
    const state = get();
    state.abortController?.abort();
    const canCancel = canTransitionPipelineStage(state.phase, "cancelled");
    set({
      phase: canCancel ? "cancelled" : state.phase,
      runGeneration: state.runGeneration + 1,
      message: canCancel ? "Processing cancelled" : state.message,
      abortController: null,
    });
  },

  complete: (success, expectedGeneration) => {
    const state = get();
    if (isStaleGeneration(state.runGeneration, expectedGeneration)) {
      return false;
    }
    const targetPhase: ProcessingPhase = success ? "complete" : "error";
    if (!canTransitionPipelineStage(state.phase, targetPhase)) {
      return false;
    }
    set({
      phase: targetPhase,
      progress: 100,
      message: success ? "Processing complete!" : "Processing failed",
      stats: { ...state.stats, endTime: new Date() },
      abortController: null,
    });
    return true;
  },

  reset: () => {
    const prev = get();
    prev.abortController?.abort();
    set({
      phase: "idle",
      runGeneration: prev.runGeneration + 1,
      progress: 0,
      currentFile: null,
      message: "",
      fileStatuses: new Map(),
      errors: [],
      stats: initialStats,
      abortController: null,
    });
  },
}));

function getPhaseMessage(phase: ProcessingPhase): string {
  switch (phase) {
    case "idle":
      return "Ready";
    case "scanning":
      return "Scanning files...";
    case "analyzing":
      return "Analyzing content...";
    case "planning":
      return "Planning processing...";
    case "processing":
      return "Processing files...";
    case "writing":
      return "Writing output...";
    case "complete":
      return "Complete!";
    case "error":
      return "Error occurred";
    case "cancelled":
      return "Cancelled";
  }
}

export const usePhase = () => useProcessingStore((state) => state.phase);

export const useRunGeneration = () => useProcessingStore((state) => state.runGeneration);

export const useProgress = () =>
  useProcessingStore((state) => ({
    phase: state.phase,
    progress: state.progress,
    currentFile: state.currentFile,
    message: state.message,
  }));

export const useErrors = () => useProcessingStore((state) => state.errors);

export const useStats = () => useProcessingStore((state) => state.stats);

export const useIsProcessing = () =>
  useProcessingStore((state) => isPipelineStageActive(state.phase));

export const useIsComplete = () =>
  useProcessingStore((state) => state.phase === "complete");

export const useElapsedTime = () =>
  useProcessingStore((state) => {
    const { startTime, endTime } = state.stats;
    if (!startTime) return 0;
    const end = endTime || new Date();
    return Math.max(0, end.getTime() - startTime.getTime());
  });
