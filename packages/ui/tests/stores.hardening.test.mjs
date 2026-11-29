import test from "node:test";
import assert from "node:assert/strict";
import { useProcessingStore, useSessionStore } from "../dist/stores/index.js";

test("Phase 3 Hardening: useProcessingStore enforces monotonic runGeneration and aborts prior runs", () => {
  useProcessingStore.getState().reset();
  const c1 = useProcessingStore.getState().startProcessing();
  const gen1 = useProcessingStore.getState().runGeneration;

  assert.equal(c1.signal.aborted, false);
  assert.equal(useProcessingStore.getState().phase, "scanning");

  // Starting a second run must abort the first run's AbortController and advance generation
  const c2 = useProcessingStore.getState().startProcessing();
  const gen2 = useProcessingStore.getState().runGeneration;
  assert.equal(c1.signal.aborted, true);
  assert.equal(c2.signal.aborted, false);
  assert.equal(gen2, gen1 + 1);

  // Stale gen1 updates MUST be dropped
  assert.equal(useProcessingStore.getState().setPhase("complete", "stale", gen1), false);
  assert.equal(useProcessingStore.getState().phase, "scanning");
  useProcessingStore.getState().setProgress(99, "stale.md", gen1);
  assert.equal(useProcessingStore.getState().progress, 0);
  assert.equal(useProcessingStore.getState().currentFile, null);
  assert.equal(useProcessingStore.getState().complete(true, gen1), false);
  assert.equal(useProcessingStore.getState().phase, "scanning");

  // Valid gen2 forward progression succeeds
  assert.equal(useProcessingStore.getState().setPhase("processing", "live", gen2), true);
  useProcessingStore.getState().setProgress(42, "good.md", gen2);
  assert.equal(useProcessingStore.getState().progress, 42);

  // Backwards active transition (processing -> scanning) is rejected
  assert.equal(useProcessingStore.getState().setPhase("scanning", "illegal", gen2), false);
  assert.equal(useProcessingStore.getState().phase, "processing");

  // Cancel aborts c2, increments generation, and blocks resurrection into complete
  useProcessingStore.getState().cancel();
  assert.equal(c2.signal.aborted, true);
  assert.equal(useProcessingStore.getState().phase, "cancelled");
  assert.equal(useProcessingStore.getState().runGeneration, gen2 + 1);
  assert.equal(useProcessingStore.getState().complete(true), false);
  assert.equal(useProcessingStore.getState().complete(true, gen2), false);
  assert.equal(useProcessingStore.getState().phase, "cancelled");

  // Reset aborts any active controller
  const c3 = useProcessingStore.getState().startProcessing();
  assert.equal(c3.signal.aborted, false);
  useProcessingStore.getState().reset();
  assert.equal(c3.signal.aborted, true);
  assert.equal(useProcessingStore.getState().phase, "idle");
});

test("Phase 3 Hardening: useSessionStore enforces canonical SessionPhase and generation guards", () => {
  useSessionStore.getState().reset();
  assert.equal(useSessionStore.getState().phase, "input");

  // Illegal jump input -> results rejected
  assert.equal(useSessionStore.getState().setSessionPhase("results"), false);
  assert.equal(useSessionStore.getState().phase, "input");

  useSessionStore.getState().setInput({ type: "folder", path: "/a", name: "a" });
  const g1 = useSessionStore.getState().sessionGeneration;
  assert.equal(useSessionStore.getState().setSessionPhase("scanning", g1), true);

  // User starts a new folder input while old scan was in flight
  useSessionStore.getState().setInput({ type: "folder", path: "/b", name: "b" });
  const g2 = useSessionStore.getState().sessionGeneration;
  assert.equal(g2, g1 + 1);
  assert.equal(useSessionStore.getState().phase, "input");

  // Stale g1 scan trying to write preview/plan/results is dropped
  assert.equal(useSessionStore.getState().setSessionPhase("preview", g1), false);
  useSessionStore.getState().setAnalyzedFiles([], g1);
  useSessionStore.getState().setPlan(null, g1);
  assert.equal(useSessionStore.getState().phase, "input");

  // Valid g2 lifecycle
  assert.equal(useSessionStore.getState().setSessionPhase("scanning", g2), true);
  assert.equal(useSessionStore.getState().setSessionPhase("preview", g2), true);
  assert.equal(useSessionStore.getState().setSessionPhase("processing", g2), true);
  assert.equal(useSessionStore.getState().setSessionPhase("cancelled", g2), true);

  // Cancelled cannot jump directly to results
  assert.equal(useSessionStore.getState().setSessionPhase("results", g2), false);
  assert.equal(useSessionStore.getState().phase, "cancelled");
});
