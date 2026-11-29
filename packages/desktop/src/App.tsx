/**
 * Main Flatpack Desktop Application
 * Hardened with monotonic run-generation guards, canonical phase transitions,
 * and complete timer/abort teardown on cancel, reset, and unmount.
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AppShell,
  PhaseManager,
  InputPhase,
  PreviewPhase,
  ProcessingPhaseView,
  ResultsPhase,
  type AppPhase,
  type PreviewFileNode,
  type PreviewStats,
  type Warning,
  type LogEntry,
  type ErrorAction,
  type ResultsStats,
  type FailedFile,
} from "@flatpack/ui";
import {
  canTransitionSessionPhase,
  createMonotonicGenerationGuard,
  TIER_LIMITS,
  type SessionPhase,
} from "@flatpack/core";
import { tauriAdapter } from "./tauri-adapter";

function buildPreviewTree(
  files: Array<{
    path: string;
    relativePath: string;
    name: string;
    isDirectory: boolean;
    size: number;
  }>
): PreviewFileNode[] {
  const root: PreviewFileNode[] = [];
  const pathMap = new Map<string, PreviewFileNode>();

  const sortedFiles = [...files].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    return a.relativePath.localeCompare(b.relativePath);
  });

  for (const file of sortedFiles) {
    const node: PreviewFileNode = {
      name: file.name,
      path: file.relativePath,
      isDirectory: file.isDirectory,
      size: file.size,
      action: file.isDirectory ? undefined : "keep",
      children: file.isDirectory ? [] : undefined,
    };

    pathMap.set(file.relativePath, node);

    const parentPath = file.relativePath.includes("/")
      ? file.relativePath.substring(0, file.relativePath.lastIndexOf("/"))
      : "";

    if (parentPath && pathMap.has(parentPath)) {
      const parent = pathMap.get(parentPath)!;
      parent.children = parent.children || [];
      parent.children.push(node);
    } else if (!parentPath) {
      root.push(node);
    }
  }

  return root;
}

const EMPTY_PREVIEW_STATS: PreviewStats = {
  totalFiles: 0,
  totalSize: 0,
  totalWords: 0,
  outputSources: 0,
  maxSources: TIER_LIMITS.pro.maxSources,
  actions: { keep: 0, convert: 0, merge: 0, chunk: 0, ocr: 0, fail: 0 },
};

function toAppPhase(sessionPhase: SessionPhase): AppPhase {
  switch (sessionPhase) {
    case "input":
    case "scanning":
      return "input";
    case "preview":
    case "cancelled":
    case "failed":
      return "preview";
    case "processing":
      return "processing";
    case "results":
      return "results";
  }
}

export default function App() {
  const [sessionPhase, setSessionPhase] = useState<SessionPhase>("input");
  const [isLoading, setIsLoading] = useState(false);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [progress, setProgress] = useState(0);
  const [processedCount, setProcessedCount] = useState(0);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [currentFile, setCurrentFile] = useState<string | null>(null);

  const [previewFiles, setPreviewFiles] = useState<PreviewFileNode[]>([]);
  const [previewStats, setPreviewStats] = useState<PreviewStats>(EMPTY_PREVIEW_STATS);
  const [warnings, setWarnings] = useState<Warning[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>("");

  const runGuardRef = useRef(createMonotonicGenerationGuard());
  const abortControllerRef = useRef<AbortController | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const transitionPhase = useCallback((next: SessionPhase) => {
    setSessionPhase((prev) =>
      prev === next || canTransitionSessionPhase(prev, next) ? next : prev
    );
  }, []);

  // Load config on mount and tear down active timers/runs on unmount
  useEffect(() => {
    invoke("load_config").catch(console.error);
    const guard = runGuardRef.current;
    return () => {
      guard.next();
      abortControllerRef.current?.abort();
      clearTimers();
    };
  }, [clearTimers]);

  const handleFolderSelect = useCallback(async () => {
    abortControllerRef.current?.abort();
    clearTimers();
    const runToken = runGuardRef.current.next();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsLoading(true);
    transitionPhase("scanning");

    try {
      const result = await tauriAdapter.selectFolder({
        title: "Select folder to process",
      });
      if (!runGuardRef.current.isCurrent(runToken)) return;

      if (result) {
        setSelectedPath(result.path);

        const scanner = tauriAdapter.getScanner();
        const scanResult = await scanner.scan(result.path, { signal: controller.signal });
        if (!runGuardRef.current.isCurrent(runToken)) return;

        const tree = buildPreviewTree(scanResult.files);
        setPreviewFiles(tree);

        const files = scanResult.files.filter((f) => !f.isDirectory);
        const totalSize = files.reduce((sum, f) => sum + f.size, 0);

        setPreviewStats({
          totalFiles: scanResult.totalFiles,
          totalSize,
          totalWords: 0,
          outputSources: scanResult.totalFiles,
          maxSources: TIER_LIMITS.pro.maxSources,
          actions: {
            keep: scanResult.totalFiles,
            convert: 0,
            merge: 0,
            chunk: 0,
            ocr: 0,
            fail: 0,
          },
        });

        setWarnings([]);
        transitionPhase("preview");
      } else {
        transitionPhase("input");
      }
    } catch (error) {
      if (!runGuardRef.current.isCurrent(runToken)) return;
      console.error("Failed to select folder:", error);
      transitionPhase("input");
    } finally {
      if (runGuardRef.current.isCurrent(runToken)) {
        setIsLoading(false);
      }
    }
  }, [clearTimers, transitionPhase]);

  const handleZipSelect = useCallback(async () => {
    abortControllerRef.current?.abort();
    clearTimers();
    const runToken = runGuardRef.current.next();

    setIsLoading(true);
    transitionPhase("scanning");

    try {
      const results = await tauriAdapter.selectFiles({
        title: "Select ZIP archive",
        filters: [{ name: "ZIP Archives", extensions: ["zip"] }],
      });
      if (!runGuardRef.current.isCurrent(runToken)) return;

      if (results && results.length > 0) {
        const zipPath = results[0].path;
        setSelectedPath(zipPath);

        setPreviewFiles([
          {
            name: results[0].name,
            path: results[0].name,
            isDirectory: false,
            size: results[0].size || 0,
            action: "keep",
          },
        ]);

        setPreviewStats({
          totalFiles: 1,
          totalSize: results[0].size || 0,
          totalWords: 0,
          outputSources: 1,
          maxSources: TIER_LIMITS.pro.maxSources,
          actions: { keep: 1, convert: 0, merge: 0, chunk: 0, ocr: 0, fail: 0 },
        });

        setWarnings([
          {
            id: "zip-info",
            type: "general",
            message: "ZIP extraction will be performed during processing",
          },
        ]);

        transitionPhase("preview");
      } else {
        transitionPhase("input");
      }
    } catch (error) {
      if (!runGuardRef.current.isCurrent(runToken)) return;
      console.error("Failed to select ZIP:", error);
      transitionPhase("input");
    } finally {
      if (runGuardRef.current.isCurrent(runToken)) {
        setIsLoading(false);
      }
    }
  }, [clearTimers, transitionPhase]);

  const handleConfirmProcessing = useCallback(async () => {
    abortControllerRef.current?.abort();
    clearTimers();
    const runToken = runGuardRef.current.next();

    transitionPhase("processing");
    setProgress(0);
    setProcessedCount(0);
    setElapsedTime(0);
    setLogEntries([
      {
        id: "1",
        timestamp: Date.now(),
        type: "info",
        message: `Starting processing of ${selectedPath}...`,
      },
    ]);

    let currentProgress = 0;
    const totalFiles = previewStats.totalFiles || 1;
    const startTime = Date.now();

    intervalRef.current = setInterval(() => {
      if (!runGuardRef.current.isCurrent(runToken)) {
        clearTimers();
        return;
      }

      currentProgress += 15;
      if (currentProgress > 100) currentProgress = 100;

      setProgress(currentProgress);
      setProcessedCount(Math.floor((currentProgress / 100) * totalFiles));
      setElapsedTime(Date.now() - startTime);
      setCurrentFile(
        currentProgress < 100
          ? `Processing file ${Math.floor((currentProgress / 100) * totalFiles) + 1}...`
          : null
      );

      setLogEntries((prev) => [
        ...prev,
        {
          id: String(prev.length + 1),
          timestamp: Date.now(),
          type: currentProgress === 100 ? "success" : "info",
          message:
            currentProgress === 100
              ? "Processing complete!"
              : `Processing... ${Math.floor(currentProgress)}%`,
        },
      ]);

      if (currentProgress >= 100) {
        clearTimers();
        timeoutRef.current = setTimeout(() => {
          if (runGuardRef.current.isCurrent(runToken)) {
            transitionPhase("results");
          }
        }, 500);
      }
    }, 500);
  }, [selectedPath, previewStats.totalFiles, clearTimers, transitionPhase]);

  const handleCancelInput = useCallback(() => {
    runGuardRef.current.next();
    abortControllerRef.current?.abort();
    clearTimers();
    transitionPhase("input");
    setPreviewFiles([]);
    setPreviewStats(EMPTY_PREVIEW_STATS);
    setWarnings([]);
    setSelectedPath("");
  }, [clearTimers, transitionPhase]);

  const handleCancelProcessing = useCallback(() => {
    runGuardRef.current.next();
    abortControllerRef.current?.abort();
    clearTimers();
    transitionPhase("cancelled");
  }, [clearTimers, transitionPhase]);

  const handleErrorAction = useCallback((_action: ErrorAction) => {
    // Error prompt acknowledgement
  }, []);

  const handleStartOver = useCallback(() => {
    runGuardRef.current.next();
    abortControllerRef.current?.abort();
    clearTimers();
    transitionPhase("input");
    setProgress(0);
    setProcessedCount(0);
    setElapsedTime(0);
    setLogEntries([]);
    setCurrentFile(null);
    setPreviewFiles([]);
    setPreviewStats(EMPTY_PREVIEW_STATS);
    setWarnings([]);
    setSelectedPath("");
  }, [clearTimers, transitionPhase]);

  const handleOpenFolder = useCallback(async () => {
    console.log("Opening folder:", selectedPath);
  }, [selectedPath]);

  const handleDownloadZip = useCallback(async () => {
    const savePath = await tauriAdapter.selectSavePath({
      title: "Save ZIP archive",
      defaultPath: "flatpack-output.zip",
      filters: [{ name: "ZIP Archives", extensions: ["zip"] }],
    });

    if (savePath) {
      console.log("Saving ZIP to:", savePath);
    }
  }, []);

  const resultsStats: ResultsStats = {
    success: previewStats.totalFiles,
    warnings: warnings.length,
    failures: 0,
    totalFiles: previewStats.totalFiles,
    outputSources: previewStats.outputSources,
    totalSize: previewStats.totalSize,
    totalWords: previewStats.totalWords,
    duration: elapsedTime,
  };

  const failures: FailedFile[] = [];
  const phase: AppPhase = toAppPhase(sessionPhase);

  const renderPhase = () => {
    switch (phase) {
      case "input":
        return (
          <InputPhase
            onFolderSelect={handleFolderSelect}
            onZipSelect={handleZipSelect}
            isLoading={isLoading}
          />
        );
      case "preview":
        return (
          <PreviewPhase
            files={previewFiles}
            stats={previewStats}
            warnings={warnings}
            onConfirm={handleConfirmProcessing}
            onCancel={handleCancelInput}
          />
        );
      case "processing":
        return (
          <ProcessingPhaseView
            stage={progress >= 100 ? "complete" : "processing"}
            progress={progress}
            processedCount={processedCount}
            totalCount={previewStats.totalFiles}
            elapsedTime={elapsedTime}
            currentFile={currentFile}
            currentAction="convert"
            logEntries={logEntries}
            error={null}
            onCancel={handleCancelProcessing}
            onErrorAction={handleErrorAction}
          />
        );
      case "results":
        return (
          <ResultsPhase
            stats={resultsStats}
            actions={previewStats.actions}
            failures={failures}
            manifest={{ version: "1.0", files: previewStats.totalFiles }}
            onOpenFolder={handleOpenFolder}
            onDownloadZip={handleDownloadZip}
            onStartOver={handleStartOver}
            isDesktop={true}
          />
        );
      default:
        return null;
    }
  };

  return (
    <AppShell>
      <PhaseManager currentPhase={phase}>{renderPhase()}</PhaseManager>
    </AppShell>
  );
}
