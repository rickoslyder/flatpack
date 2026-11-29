import test from "node:test";
import assert from "node:assert/strict";
import {
  useSessionStore,
  useProcessingStore,
  useConfigStore,
} from "../dist/stores/index.js";

test("Phase 1 Characterization: useSessionStore lifecycle and history cap", () => {
  useSessionStore.getState().reset();
  assert.equal(useSessionStore.getState().input, null);
  assert.deepEqual(useSessionStore.getState().history, []);

  useSessionStore.getState().setInput({ type: "folder", path: "/docs", name: "docs" });
  assert.equal(useSessionStore.getState().input?.type, "folder");

  for (let i = 0; i < 60; i++) {
    useSessionStore.getState().addToHistory({
      id: `h-${i}`,
      inputName: `folder-${i}`,
      inputType: "folder",
      outputPath: `/out/${i}`,
      timestamp: new Date("2026-01-01T00:00:00Z"),
      stats: { inputFiles: 1, outputFiles: 1, duration: 10 },
      success: true,
    });
  }
  assert.equal(useSessionStore.getState().history.length, 50);
  assert.equal(useSessionStore.getState().history[0]?.id, "h-59");

  useSessionStore.getState().resetSession();
  assert.equal(useSessionStore.getState().input, null);
  assert.equal(useSessionStore.getState().history.length, 50);

  useSessionStore.getState().reset();
  assert.equal(useSessionStore.getState().history.length, 0);
});

test("Phase 1 Characterization: useProcessingStore lifecycle", () => {
  useProcessingStore.getState().reset();
  assert.equal(useProcessingStore.getState().phase, "idle");

  const controller = useProcessingStore.getState().startProcessing();
  assert.equal(useProcessingStore.getState().phase, "scanning");
  assert.equal(controller.signal.aborted, false);

  useProcessingStore.getState().setPhase("processing", "Working");
  assert.equal(useProcessingStore.getState().phase, "processing");
  assert.equal(useProcessingStore.getState().message, "Working");

  useProcessingStore.getState().setProgress(50, "a.md");
  assert.equal(useProcessingStore.getState().progress, 50);
  assert.equal(useProcessingStore.getState().currentFile, "a.md");

  useProcessingStore.getState().cancel();
  assert.equal(controller.signal.aborted, true);
  assert.equal(useProcessingStore.getState().phase, "cancelled");

  useProcessingStore.getState().startProcessing();
  useProcessingStore.getState().complete(true);
  assert.equal(useProcessingStore.getState().phase, "complete");
  assert.equal(useProcessingStore.getState().progress, 100);
});

test("Phase 1 Characterization: useConfigStore updates and reset", () => {
  useConfigStore.getState().reset();
  assert.equal(useConfigStore.getState().config.tier, "pro");
  assert.equal(useConfigStore.getState().preferences.theme, "system");

  useConfigStore.getState().setConfig({ tier: "free", createZip: true });
  useConfigStore.getState().setPreferences({ theme: "dark" });
  assert.equal(useConfigStore.getState().config.tier, "free");
  assert.equal(useConfigStore.getState().config.createZip, true);
  assert.equal(useConfigStore.getState().preferences.theme, "dark");

  useConfigStore.getState().reset();
  assert.equal(useConfigStore.getState().config.tier, "pro");
  assert.equal(useConfigStore.getState().preferences.theme, "system");
});
