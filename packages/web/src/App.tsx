/**
 * Main Flatpack Web Application
 * Wired to hardened @flatpack/ui Zustand stores (useSessionStore, useProcessingStore)
 * and @flatpack/core's canonical analyzeFiles + processFiles pipeline (bundling,
 * semantic chunking, accurate word counts, and atomic output generation).
 */

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import {
  AppShell,
  PhaseManager,
  InputPhase,
  PreviewPhase,
  ProcessingPhaseView,
  ResultsPhase,
  useSessionStore,
  useProcessingStore,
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
  analyzeFiles,
  generateProcessingPlan,
  processFiles,
  DEFAULT_CONFIG,
  TIER_LIMITS,
  type ScanResult,
  type ScannedFile,
  type ProcessingPlan,
  type ProcessingResults,
  type AnalyzedFile,
  type FlatpackConfig,
  type SessionPhase,
} from "@flatpack/core";
import { webAdapter } from "./web-adapter";

function buildPreviewTree(
  files: ScannedFile[],
  analyzedMap: Map<string, AnalyzedFile>,
  plan?: ProcessingPlan
): PreviewFileNode[] {
  const root: PreviewFileNode[] = [];
  const pathMap = new Map<string, PreviewFileNode>();

  const sortedFiles = [...files].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.relativePath.localeCompare(b.relativePath);
  });

  const plannedByPath = new Map(
    (plan?.files ?? []).map((f) => [f.source.relativePath, f])
  );

  for (const file of sortedFiles) {
    const analyzed = analyzedMap.get(file.relativePath);
    const planned = plannedByPath.get(file.relativePath);

    let action: PreviewFileNode["action"] = undefined;
    let warning: string | undefined;

    if (!file.isDirectory && analyzed) {
      const tier = analyzed.tier;
      if (tier === "passthrough") action = "keep";
      else if (tier === "conversion") action = "convert";
      else if (tier === "ocr") {
        action = "fail";
        warning = "OCR not available in web version";
      } else if (tier === "unsupported") {
        action = "fail";
        warning = "Unsupported file format";
      }

      if (planned?.action === "merge") action = "merge";
      if (planned?.action === "chunk") action = "chunk";
    }

    const node: PreviewFileNode = {
      name: file.name,
      path: file.relativePath,
      isDirectory: file.isDirectory,
      size: file.size,
      wordCount: analyzed?.wordCount,
      action,
      warning,
      children: file.isDirectory ? [] : undefined,
    };

    pathMap.set(file.relativePath, node);

    const parentPath = file.relativePath.includes("/")
      ? file.relativePath.substring(0, file.relativePath.lastIndexOf("/"))
      : "";

    if (parentPath && pathMap.has(parentPath)) {
      pathMap.get(parentPath)!.children!.push(node);
    } else if (!parentPath) {
      root.push(node);
    }
  }

  return root;
}

function calculateStats(
  files: ScannedFile[],
  analyzed: AnalyzedFile[],
  plan: ProcessingPlan,
  tier: "pro" | "free"
): PreviewStats {
  const actions = { keep: 0, convert: 0, merge: 0, chunk: 0, ocr: 0, fail: 0 };

  for (const p of plan.files) {
    if (p.action === "keep") actions.keep++;
    else if (p.action === "convert") actions.convert++;
    else if (p.action === "merge") actions.merge++;
    else if (p.action === "chunk") actions.chunk++;
    else if (p.action === "ocr") actions.ocr++;
    else if (p.action === "fail" || p.action === "skip") actions.fail++;
  }
  actions.fail += plan.skipped.length;

  const totalSize = files.reduce((sum, f) => sum + (f.isDirectory ? 0 : f.size), 0);
  const totalWords = analyzed.reduce((sum, f) => sum + (f.wordCount || 0), 0);

  return {
    totalFiles: files.filter((f) => !f.isDirectory).length,
    totalSize,
    totalWords,
    outputSources: plan.summary.totalOutputFiles,
    maxSources: TIER_LIMITS[tier].maxSources,
    actions,
  };
}

function generateWarnings(plan: ProcessingPlan): Warning[] {
  const warnings: Warning[] = [];
  let id = 0;

  for (const w of plan.warnings) {
    warnings.push({
      id: String(++id),
      type: "general",
      message: w.message,
    });
  }

  for (const file of plan.skipped) {
    warnings.push({
      id: String(++id),
      type: "format",
      message: `Unsupported: ${file.source.name}`,
      filePath: file.source.relativePath,
    });
  }

  return warnings;
}

function toAppPhase(sessionPhase: SessionPhase, hasPreview: boolean): AppPhase {
  switch (sessionPhase) {
    case "input":
    case "scanning":
      return "input";
    case "preview":
      return "preview";
    case "cancelled":
    case "failed":
      return hasPreview ? "preview" : "input";
    case "processing":
      return "processing";
    case "results":
      return "results";
  }
}

export default function App() {
  // Canonical Zustand stores (single source of truth for phase & generation guards)
  const sessionPhase = useSessionStore((s) => s.phase);
  const plan = useSessionStore((s) => s.plan);
  const processingResults = useSessionStore((s) => s.results);
  const progress = useProcessingStore((s) => s.progress);
  const currentFile = useProcessingStore((s) => s.currentFile);

  const [isLoading, setIsLoading] = useState(false);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [processedCount, setProcessedCount] = useState(0);
  const [totalWorkItems, setTotalWorkItems] = useState(0);
  const [elapsedTime, setElapsedTime] = useState(0);

  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  const [previewFiles, setPreviewFiles] = useState<PreviewFileNode[]>([]);
  const [previewStats, setPreviewStats] = useState<PreviewStats | null>(null);
  const [warnings, setWarnings] = useState<Warning[]>([]);
  const [failures, setFailures] = useState<FailedFile[]>([]);
  const [outputFiles, setOutputFiles] = useState<Map<string, string | Uint8Array>>(new Map());
  const [processingDuration, setProcessingDuration] = useState(0);

  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startTimeRef = useRef<number>(0);

  const config: FlatpackConfig = useMemo(() => ({ ...DEFAULT_CONFIG, tier: "pro" }), []);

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

  // Unmount cleanup: abort any active run, clear all timers, and revoke pending download URLs
  useEffect(() => {
    return () => {
      clearTimers();
      useProcessingStore.getState().reset();
      webAdapter.disposePendingDownloads();
    };
  }, [clearTimers]);

  const addLog = useCallback((type: LogEntry["type"], message: string) => {
    setLogEntries((prev) => [
      ...prev,
      { id: String(prev.length + 1), timestamp: Date.now(), type, message },
    ]);
  }, []);

  const handleFolderSelect = useCallback(async () => {
    clearTimers();
    const controller = useProcessingStore.getState().startProcessing();
    const runGen = useProcessingStore.getState().runGeneration;

    useSessionStore.getState().resetSession();
    const sessionGen = useSessionStore.getState().sessionGeneration;
    useSessionStore.getState().setSessionPhase("scanning", sessionGen);

    setIsLoading(true);

    try {
      const result = await webAdapter.selectFolder();
      if (
        useProcessingStore.getState().runGeneration !== runGen ||
        useSessionStore.getState().sessionGeneration !== sessionGen
      ) {
        return;
      }

      if (!result) {
        useProcessingStore.getState().reset();
        useSessionStore.getState().setSessionPhase("input", sessionGen);
        setIsLoading(false);
        return;
      }

      addLog("info", `Scanning folder: ${result.name}`);

      const scanner = webAdapter.getScanner();
      const scan = await scanner.scan(result.path, {
        ignorePatterns: config.ignorePatterns,
        signal: controller.signal,
      });
      if (
        useProcessingStore.getState().runGeneration !== runGen ||
        useSessionStore.getState().sessionGeneration !== sessionGen
      ) {
        return;
      }

      setScanResult(scan);
      addLog("info", `Found ${scan.totalFiles} files in ${scan.totalDirectories} directories`);

      // Run canonical @flatpack/core file analyzer for real word counts, encoding, & warnings
      useProcessingStore.getState().setPhase("analyzing", "Analyzing files...", runGen);
      const analyzed = await analyzeFiles(scan.files, {
        config,
        allFiles: scan.files,
        readFile: (path) => scanner.readFile(path),
        deepAnalysis: true,
        signal: controller.signal,
      });
      if (
        useProcessingStore.getState().runGeneration !== runGen ||
        useSessionStore.getState().sessionGeneration !== sessionGen
      ) {
        return;
      }

      useProcessingStore.getState().setPhase("planning", "Building processing plan...", runGen);
      const processingPlan = generateProcessingPlan(analyzed, config);
      useSessionStore.getState().setAnalyzedFiles(analyzed, sessionGen);
      useSessionStore.getState().setPlan(processingPlan, sessionGen);

      const analyzedMap = new Map(analyzed.map((a) => [a.relativePath, a]));
      const tree = buildPreviewTree(scan.files, analyzedMap, processingPlan);
      setPreviewFiles(tree);

      const stats = calculateStats(scan.files, analyzed, processingPlan, config.tier);
      setPreviewStats(stats);

      const warns = generateWarnings(processingPlan);
      setWarnings(warns);

      addLog("success", "Analysis complete");
      useProcessingStore.getState().reset();
      useSessionStore.getState().setSessionPhase("preview", sessionGen);
    } catch (error) {
      if (
        useProcessingStore.getState().runGeneration !== runGen ||
        useSessionStore.getState().sessionGeneration !== sessionGen
      ) {
        return;
      }
      console.error("Failed to select folder:", error);
      addLog("error", `Failed: ${error instanceof Error ? error.message : "Unknown error"}`);
      useProcessingStore.getState().reset();
      useSessionStore.getState().setSessionPhase("input", sessionGen);
    } finally {
      if (useSessionStore.getState().sessionGeneration === sessionGen) {
        setIsLoading(false);
      }
    }
  }, [addLog, clearTimers, config]);

  const handleZipSelect = useCallback(async () => {
    setIsLoading(true);
    try {
      const result = await webAdapter.selectZipFile();
      if (!result) {
        setIsLoading(false);
        return;
      }

      addLog("info", `Selected ZIP: ${result.name}`);
      addLog("error", "ZIP extraction not yet implemented - please use folder selection");
    } catch (error) {
      console.error("Failed to select ZIP:", error);
      addLog("error", `Failed: ${error instanceof Error ? error.message : "Unknown error"}`);
    } finally {
      setIsLoading(false);
    }
  }, [addLog]);

  const handleConfirmProcessing = useCallback(async () => {
    if (!scanResult || !plan) return;

    const sessionGen = useSessionStore.getState().sessionGeneration;
    // Enforce canonical transition (preview / cancelled / failed -> processing) BEFORE spawning work
    const transitioned = useSessionStore
      .getState()
      .setSessionPhase("processing", sessionGen);
    if (!transitioned) {
      return;
    }

    clearTimers();
    const controller = useProcessingStore.getState().startProcessing();
    const runGen = useProcessingStore.getState().runGeneration;

    const plannedWorkTotal =
      plan.files.filter(
        (f) => f.action !== "fail" && f.action !== "skip" && f.action !== "merge"
      ).length + plan.bundles.length;

    setProcessedCount(0);
    setTotalWorkItems(plannedWorkTotal);
    setElapsedTime(0);
    setLogEntries([]);
    startTimeRef.current = Date.now();

    addLog("info", "Starting processing...");

    intervalRef.current = setInterval(() => {
      if (useProcessingStore.getState().runGeneration === runGen) {
        setElapsedTime(Date.now() - startTimeRef.current);
      }
    }, 100);

    try {
      // Route through @flatpack/core's canonical processFiles pipeline (bundles, chunks, manifest)
      const memoryWriter = webAdapter.createMemoryWriter();
      const results: ProcessingResults = await processFiles(scanResult, {
        config,
        scanner: webAdapter.getScanner(),
        writer: memoryWriter,
        outputConfig: {
          outputPath: scanResult.root,
          createZip: true,
          includeManifest: true,
          includeStructure: true,
          copyFailures: true,
        },
        signal: controller.signal,
        onProgress: {
          onStageChange: (stage) => {
            if (useProcessingStore.getState().runGeneration === runGen) {
              useProcessingStore.getState().setPhase(stage, undefined, runGen);
            }
          },
          onPlanReady: (readyPlan) => {
            if (useSessionStore.getState().sessionGeneration === sessionGen) {
              useSessionStore.getState().setPlan(readyPlan, sessionGen);
            }
          },
          onProcess: (processed, total, file) => {
            if (useProcessingStore.getState().runGeneration !== runGen) return;
            const pct = total > 0 ? Math.round((processed / total) * 100) : 100;
            setProcessedCount(processed);
            setTotalWorkItems(total);
            useProcessingStore.getState().setProgress(pct, file, runGen);
            addLog("info", `Processed: ${file}`);
          },
          onError: (err, file) => {
            if (useProcessingStore.getState().runGeneration !== runGen) return;
            addLog("error", file ? `Failed: ${file} - ${err.message}` : `Error: ${err.message}`);
          },
        },
      });

      if (
        controller.signal.aborted ||
        useProcessingStore.getState().runGeneration !== runGen ||
        useSessionStore.getState().sessionGeneration !== sessionGen
      ) {
        return;
      }

      const emittedFiles = new Map(memoryWriter.getFiles());
      const uiFailures: FailedFile[] = results.failures.map((f) => ({
        path: f.originalPath,
        reason: f.reason,
      }));

      setOutputFiles(emittedFiles);
      setFailures(uiFailures);
      setProcessingDuration(results.duration);
      useSessionStore.getState().setResults(results, sessionGen);
      useProcessingStore.getState().setProgress(100, undefined, runGen);
      useProcessingStore.getState().complete(results.success, runGen);

      addLog("success", `Processing complete! ${emittedFiles.size} files generated.`);

      clearTimers();
      timeoutRef.current = setTimeout(() => {
        if (
          useProcessingStore.getState().runGeneration === runGen &&
          useSessionStore.getState().sessionGeneration === sessionGen
        ) {
          useSessionStore.getState().setSessionPhase("results", sessionGen);
        }
      }, 500);
    } catch (error) {
      clearTimers();
      if (
        useProcessingStore.getState().runGeneration !== runGen ||
        useSessionStore.getState().sessionGeneration !== sessionGen
      ) {
        return;
      }
      if (controller.signal.aborted) {
        addLog("info", "Processing cancelled");
        useSessionStore.getState().setSessionPhase("cancelled", sessionGen);
      } else {
        addLog(
          "error",
          `Processing failed: ${error instanceof Error ? error.message : "Unknown error"}`
        );
        useProcessingStore.getState().complete(false, runGen);
        useSessionStore.getState().setSessionPhase("failed", sessionGen);
      }
    }
  }, [scanResult, plan, config, addLog, clearTimers]);

  const handleCancelInput = useCallback(() => {
    clearTimers();
    useProcessingStore.getState().reset();
    useSessionStore.getState().resetSession();
    setScanResult(null);
    setPreviewFiles([]);
    setPreviewStats(null);
    setWarnings([]);
  }, [clearTimers]);

  const handleCancelProcessing = useCallback(() => {
    clearTimers();
    const sessionGen = useSessionStore.getState().sessionGeneration;
    useProcessingStore.getState().cancel();
    useSessionStore.getState().setSessionPhase("cancelled", sessionGen);
  }, [clearTimers]);

  const handleErrorAction = useCallback((_action: ErrorAction) => {
    // Error prompt acknowledgement
  }, []);

  const handleStartOver = useCallback(() => {
    clearTimers();
    useProcessingStore.getState().reset();
    useSessionStore.getState().resetSession();
    setProcessedCount(0);
    setTotalWorkItems(0);
    setElapsedTime(0);
    setLogEntries([]);
    setScanResult(null);
    setPreviewFiles([]);
    setPreviewStats(null);
    setWarnings([]);
    setFailures([]);
    setOutputFiles(new Map());
    setProcessingDuration(0);
  }, [clearTimers]);

  const handleDownloadZip = useCallback(async () => {
    if (outputFiles.size === 0) return;
    await webAdapter.downloadAsZip(outputFiles, "flatpack-output.zip");
  }, [outputFiles]);

  const manifestSummary = processingResults?.manifest.summary;
  const resultsStats: ResultsStats = {
    success: manifestSummary
      ? manifestSummary.passedThrough +
        manifestSummary.converted +
        manifestSummary.chunked +
        manifestSummary.merged +
        manifestSummary.ocrd
      : Math.max(0, outputFiles.size - 2),
    warnings: warnings.length,
    failures: failures.length,
    totalFiles: manifestSummary?.totalInputFiles ?? previewStats?.totalFiles ?? 0,
    outputSources: manifestSummary?.totalOutputFiles ?? outputFiles.size,
    totalSize: previewStats?.totalSize ?? 0,
    totalWords: manifestSummary?.totalWordCount ?? previewStats?.totalWords ?? 0,
    duration: processingDuration,
  };

  const phase: AppPhase = toAppPhase(sessionPhase, previewStats !== null);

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
        return previewStats ? (
          <PreviewPhase
            files={previewFiles}
            stats={previewStats}
            warnings={warnings}
            onConfirm={handleConfirmProcessing}
            onCancel={handleCancelInput}
          />
        ) : null;
      case "processing":
        return (
          <ProcessingPhaseView
            stage={progress >= 100 ? "complete" : "processing"}
            progress={progress}
            processedCount={processedCount}
            totalCount={totalWorkItems}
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
            actions={previewStats?.actions || { keep: 0, convert: 0, merge: 0, chunk: 0, ocr: 0 }}
            failures={failures}
            manifest={
              processingResults?.manifest ?? { version: "1.0", files: outputFiles.size }
            }
            onDownloadZip={handleDownloadZip}
            onStartOver={handleStartOver}
            isDesktop={false}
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
