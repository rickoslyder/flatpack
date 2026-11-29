/**
 * Session store
 * Manages current session and processing history with canonical SessionPhase
 * transition enforcement and monotonic sessionGeneration guards.
 */

import { create } from "zustand";
import {
  canTransitionSessionPhase,
  isSessionPhaseActive,
  isSessionPhaseTerminal,
  type ProcessingPlan,
  type ProcessingResults,
  type AnalyzedFile,
  type SessionPhase,
} from "@flatpack/core";

/**
 * Input source type
 */
export type InputSource =
  | { type: "folder"; path: string; name: string }
  | { type: "zip"; path: string; name: string; size: number }
  | { type: "drop"; files: FileInfo[] };

/**
 * File info for dropped files
 */
export interface FileInfo {
  path: string;
  name: string;
  size: number;
  isDirectory: boolean;
}

/**
 * Session history entry
 */
export interface HistoryEntry {
  id: string;
  inputName: string;
  inputType: "folder" | "zip";
  outputPath: string;
  timestamp: Date;
  stats: {
    inputFiles: number;
    outputFiles: number;
    duration: number;
  };
  success: boolean;
}

/**
 * Session state
 */
export interface SessionState {
  /** Canonical session lifecycle phase */
  phase: SessionPhase;
  /** Monotonic session generation (incremented on new input or reset) */
  sessionGeneration: number;
  /** Current input source */
  input: InputSource | null;
  /** Output path */
  outputPath: string | null;
  /** Analyzed files (after scan) */
  analyzedFiles: AnalyzedFile[];
  /** Processing plan (after analysis) */
  plan: ProcessingPlan | null;
  /** Processing results (after completion) */
  results: ProcessingResults | null;
  /** Session history */
  history: HistoryEntry[];

  /** Transition canonical session phase with optional generation check */
  setSessionPhase: (phase: SessionPhase, expectedGeneration?: number) => boolean;
  /** Set input source (starts a fresh session generation) */
  setInput: (input: InputSource | null) => void;
  /** Set output path */
  setOutputPath: (path: string | null) => void;
  /** Set analyzed files (drops stale generation updates) */
  setAnalyzedFiles: (files: AnalyzedFile[], expectedGeneration?: number) => void;
  /** Set processing plan (drops stale generation updates) */
  setPlan: (plan: ProcessingPlan | null, expectedGeneration?: number) => void;
  /** Set processing results (drops stale generation updates) */
  setResults: (results: ProcessingResults | null, expectedGeneration?: number) => void;
  /** Add to history */
  addToHistory: (entry: HistoryEntry) => void;
  /** Clear history */
  clearHistory: () => void;
  /** Reset session (keep history, increment generation) */
  resetSession: () => void;
  /** Full reset (clears history, increments generation) */
  reset: () => void;
}

const MAX_HISTORY = 50;

function isStaleSession(current: number, expected?: number): boolean {
  return expected !== undefined && expected !== current;
}

/**
 * Session store
 */
export const useSessionStore = create<SessionState>((set, get) => ({
  phase: "input",
  sessionGeneration: 0,
  input: null,
  outputPath: null,
  analyzedFiles: [],
  plan: null,
  results: null,
  history: [],

  setSessionPhase: (nextPhase, expectedGeneration) => {
    const state = get();
    if (isStaleSession(state.sessionGeneration, expectedGeneration)) {
      return false;
    }
    if (nextPhase === state.phase) {
      return !isSessionPhaseTerminal(state.phase);
    }
    if (!canTransitionSessionPhase(state.phase, nextPhase)) {
      return false;
    }
    set({ phase: nextPhase });
    return true;
  },

  setInput: (input) =>
    set((state) => ({
      phase: "input",
      sessionGeneration: state.sessionGeneration + 1,
      input,
      analyzedFiles: [],
      plan: null,
      results: null,
    })),

  setOutputPath: (outputPath) => set({ outputPath }),

  setAnalyzedFiles: (analyzedFiles, expectedGeneration) =>
    set((state) => {
      if (isStaleSession(state.sessionGeneration, expectedGeneration)) {
        return state;
      }
      return { analyzedFiles };
    }),

  setPlan: (plan, expectedGeneration) =>
    set((state) => {
      if (isStaleSession(state.sessionGeneration, expectedGeneration)) {
        return state;
      }
      return { plan };
    }),

  setResults: (results, expectedGeneration) =>
    set((state) => {
      if (isStaleSession(state.sessionGeneration, expectedGeneration)) {
        return state;
      }
      return { results };
    }),

  addToHistory: (entry) =>
    set((state) => ({
      history: [entry, ...state.history].slice(0, MAX_HISTORY),
    })),

  clearHistory: () => set({ history: [] }),

  resetSession: () =>
    set((state) => ({
      phase: "input",
      sessionGeneration: state.sessionGeneration + 1,
      input: null,
      outputPath: null,
      analyzedFiles: [],
      plan: null,
      results: null,
    })),

  reset: () =>
    set((state) => ({
      phase: "input",
      sessionGeneration: state.sessionGeneration + 1,
      input: null,
      outputPath: null,
      analyzedFiles: [],
      plan: null,
      results: null,
      history: [],
    })),
}));

export const useSessionPhase = () => useSessionStore((state) => state.phase);
export const useSessionGeneration = () => useSessionStore((state) => state.sessionGeneration);
export const useIsSessionActive = () =>
  useSessionStore((state) => isSessionPhaseActive(state.phase));
export const useIsSessionTerminal = () =>
  useSessionStore((state) => isSessionPhaseTerminal(state.phase));
export const useInput = () => useSessionStore((state) => state.input);
export const usePlan = () => useSessionStore((state) => state.plan);
export const useResults = () => useSessionStore((state) => state.results);
export const useHistory = () => useSessionStore((state) => state.history);
export const useHasInput = () => useSessionStore((state) => state.input !== null);
export const useHasPlan = () => useSessionStore((state) => state.plan !== null);
