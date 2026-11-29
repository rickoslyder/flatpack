#!/usr/bin/env node
/**
 * Bare-Node Lean 4 state-table exporter.
 * Directly imports LIVE canonical tables from packages/core/src/state/canonical-tables.ts
 * (zero shadow copies) and generates formal/lean/FlatpackTables/Generated.lean.
 *
 * Usage:
 *   node scripts/export_state_tables.mjs          # write Generated.lean
 *   node scripts/export_state_tables.mjs --check  # fail non-zero if Generated.lean drifted
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const tablesPath = path.join(repoRoot, "packages/core/src/state/canonical-tables.ts");
const outputPath = path.join(repoRoot, "formal/lean/FlatpackTables/Generated.lean");

const tables = await import(pathToFileURL(tablesPath).href);

function toLeanIdent(raw) {
  // Convert SCREAMING_SNAKE_CASE or snake_case or lowercase to valid Lean constructor name
  if (/^[A-Z0-9_]+$/.test(raw)) {
    return raw
      .toLowerCase()
      .split("_")
      .map((part, idx) => (idx === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
      .join("");
  }
  return raw;
}

function leanString(s) {
  return JSON.stringify(s);
}

function leanBool(b) {
  return b ? "true" : "false";
}

function renderEnum(typeName, values, listName) {
  const ctors = values.map((v) => `  | ${toLeanIdent(v)}`).join("\n");
  const listItems = values.map((v) => `.${toLeanIdent(v)}`).join(", ");
  return [
    `inductive ${typeName} where`,
    ctors,
    `  deriving DecidableEq, Repr`,
    ``,
    `def ${listName} : List ${typeName} :=`,
    `  [${listItems}]`,
    ``,
  ].join("\n");
}

function renderTransitionFn(fnName, typeName, transitionMap, orderedValues) {
  const lines = [`def ${fnName} (fromState toState : ${typeName}) : Bool :=`, `  match fromState, toState with`];
  for (const fromVal of orderedValues) {
    const allowed = transitionMap[fromVal] ?? [];
    for (const toVal of allowed) {
      lines.push(`  | .${toLeanIdent(fromVal)}, .${toLeanIdent(toVal)} => true`);
    }
  }
  lines.push(`  | _, _ => false`);
  lines.push(``);
  return lines.join("\n");
}

function generateLeanSource() {
  const sections = [];

  sections.push(`/-`);
  sections.push(`  AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.`);
  sections.push(`  Source: packages/core/src/state/canonical-tables.ts`);
  sections.push(`  Generator: scripts/export_state_tables.mjs`);
  sections.push(`-/`);
  sections.push(``);
  sections.push(`namespace FlatpackTables`);
  sections.push(``);

  // 1. Session Lifecycle State Machine
  sections.push(renderEnum("SessionPhase", tables.SESSION_PHASES, "allSessionPhases"));
  sections.push(
    `def sessionActivePhases : List SessionPhase :=\n  [${tables.SESSION_ACTIVE_PHASES.map((p) => `.${toLeanIdent(p)}`).join(", ")}]\n`
  );
  sections.push(
    `def sessionTerminalPhases : List SessionPhase :=\n  [${tables.SESSION_TERMINAL_PHASES.map((p) => `.${toLeanIdent(p)}`).join(", ")}]\n`
  );
  sections.push(
    renderTransitionFn(
      "sessionCanTransition",
      "SessionPhase",
      tables.SESSION_PHASE_TRANSITIONS,
      tables.SESSION_PHASES
    )
  );

  // 2. Pipeline Execution Stage State Machine
  sections.push(renderEnum("PipelineStage", tables.PIPELINE_STAGES, "allPipelineStages"));
  sections.push(
    `def pipelineActiveStages : List PipelineStage :=\n  [${tables.PIPELINE_ACTIVE_STAGES.map((s) => `.${toLeanIdent(s)}`).join(", ")}]\n`
  );
  sections.push(
    `def pipelineTerminalStages : List PipelineStage :=\n  [${tables.PIPELINE_TERMINAL_STAGES.map((s) => `.${toLeanIdent(s)}`).join(", ")}]\n`
  );
  sections.push(
    renderTransitionFn(
      "pipelineCanTransition",
      "PipelineStage",
      tables.PIPELINE_STAGE_TRANSITIONS,
      tables.PIPELINE_STAGES
    )
  );

  // 3. NotebookLM Tiers, Limits & ZIP Safety Caps
  sections.push(renderEnum("NotebookTier", tables.NOTEBOOK_TIERS, "allNotebookTiers"));
  sections.push(
    [
      `structure TierLimitSpec where`,
      `  maxSources : Nat`,
      `  maxWordsPerSource : Nat`,
      `  maxFileSizePerSource : Nat`,
      `  deriving DecidableEq, Repr`,
      ``,
      `def tierLimits : NotebookTier → TierLimitSpec`,
      ...tables.NOTEBOOK_TIERS.map((tier) => {
        const lim = tables.CANONICAL_TIER_LIMITS[tier];
        return `  | .${toLeanIdent(tier)} => { maxSources := ${lim.maxSources}, maxWordsPerSource := ${lim.maxWordsPerSource}, maxFileSizePerSource := ${lim.maxFileSizePerSource} }`;
      }),
      ``,
    ].join("\n")
  );

  const pl = tables.CANONICAL_PROCESSING_LIMITS;
  sections.push(
    [
      `structure ProcessingLimitsSpec where`,
      `  chunkThreshold : Nat`,
      `  defaultSoftWarning : Nat`,
      `  webMaxFileSize : Nat`,
      `  minChunkWords : Nat`,
      `  chunkOverlapWords : Nat`,
      `  maxDirectoryDepth : Nat`,
      `  maxFilesPerBundle : Nat`,
      `  targetBundleSize : Nat`,
      `  maxFilenameBytes : Nat`,
      `  maxCharsPerChunk : Nat`,
      `  deriving DecidableEq, Repr`,
      ``,
      `def processingLimits : ProcessingLimitsSpec := {`,
      `  chunkThreshold := ${pl.CHUNK_THRESHOLD}`,
      `  defaultSoftWarning := ${pl.DEFAULT_SOFT_WARNING}`,
      `  webMaxFileSize := ${pl.WEB_MAX_FILE_SIZE}`,
      `  minChunkWords := ${pl.MIN_CHUNK_WORDS}`,
      `  chunkOverlapWords := ${pl.CHUNK_OVERLAP_WORDS}`,
      `  maxDirectoryDepth := ${pl.MAX_DIRECTORY_DEPTH}`,
      `  maxFilesPerBundle := ${pl.MAX_FILES_PER_BUNDLE}`,
      `  targetBundleSize := ${pl.TARGET_BUNDLE_SIZE}`,
      `  maxFilenameBytes := ${pl.MAX_FILENAME_BYTES}`,
      `  maxCharsPerChunk := ${pl.MAX_CHARS_PER_CHUNK}`,
      `}`,
      ``,
    ].join("\n")
  );

  const zl = tables.CANONICAL_ZIP_SAFETY_LIMITS;
  sections.push(
    [
      `structure ZipSafetyLimitsSpec where`,
      `  maxArchiveBytes : Nat`,
      `  maxEntries : Nat`,
      `  maxEntryUncompressedBytes : Nat`,
      `  maxTotalUncompressedBytes : Nat`,
      `  maxCompressionRatio : Nat`,
      `  ratioCheckMinBytes : Nat`,
      `  deriving DecidableEq, Repr`,
      ``,
      `def zipSafetyLimits : ZipSafetyLimitsSpec := {`,
      `  maxArchiveBytes := ${zl.maxArchiveBytes}`,
      `  maxEntries := ${zl.maxEntries}`,
      `  maxEntryUncompressedBytes := ${zl.maxEntryUncompressedBytes}`,
      `  maxTotalUncompressedBytes := ${zl.maxTotalUncompressedBytes}`,
      `  maxCompressionRatio := ${zl.maxCompressionRatio}`,
      `  ratioCheckMinBytes := ${zl.ratioCheckMinBytes}`,
      `}`,
      ``,
    ].join("\n")
  );

  // 4. File Classification & Converter Routing Policy
  sections.push(renderEnum("FileTier", tables.FILE_TIERS, "allFileTiers"));
  const fileActions = ["keep", "convert", "chunk", "merge", "ocr", "skip", "fail"];
  sections.push(renderEnum("FileAction", fileActions, "allFileActions"));
  sections.push(renderEnum("ConverterKind", tables.CONVERTER_KINDS, "allConverterKinds"));

  sections.push(
    [
      `def fileTierDefaultAction : FileTier → FileAction`,
      ...tables.FILE_TIERS.map(
        (t) => `  | .${toLeanIdent(t)} => .${toLeanIdent(tables.FILE_TIER_DEFAULT_ACTION[t])}`
      ),
      ``,
      `structure ExtensionPolicyEntry where`,
      `  extension : String`,
      `  tier : FileTier`,
      `  converter : ConverterKind`,
      `  isCode : Bool`,
      `  isData : Bool`,
      `  deriving DecidableEq, Repr`,
      ``,
      `def extensionPolicyEntries : List ExtensionPolicyEntry := [`,
      ...tables.FILE_EXTENSION_POLICY_ENTRIES.map(
        (e) =>
          `  { extension := ${leanString(e.extension)}, tier := .${toLeanIdent(e.tier)}, converter := .${toLeanIdent(e.converter)}, isCode := ${leanBool(e.isCode)}, isData := ${leanBool(e.isData)} },`
      ),
      `]`,
      ``,
      `def binaryUnsupportedExtensions : List String := [`,
      `  ${tables.BINARY_UNSUPPORTED_EXTENSIONS.map(leanString).join(", ")}`,
      `]`,
      ``,
    ].join("\n")
  );

  // 5. Error Severity & Recovery Policy Table
  sections.push(renderEnum("FlatpackErrorCode", tables.FLATPACK_ERROR_CODES, "allErrorCodes"));
  sections.push(renderEnum("ErrorSeverity", tables.ERROR_SEVERITIES, "allErrorSeverities"));
  sections.push(renderEnum("ErrorAction", tables.ERROR_ACTIONS, "allErrorActions"));

  sections.push(
    [
      `structure ErrorPolicySpec where`,
      `  defaultSeverity : ErrorSeverity`,
      `  recoverable : Bool`,
      `  fatal : Bool`,
      `  suggestedActions : List ErrorAction`,
      `  deriving DecidableEq, Repr`,
      ``,
      `def errorPolicy : FlatpackErrorCode → ErrorPolicySpec`,
      ...tables.FLATPACK_ERROR_CODES.map((code) => {
        const p = tables.ERROR_POLICY_TABLE[code];
        const actions = p.suggestedActions.map((a) => `.${toLeanIdent(a)}`).join(", ");
        return `  | .${toLeanIdent(code)} => { defaultSeverity := .${toLeanIdent(p.defaultSeverity)}, recoverable := ${leanBool(p.recoverable)}, fatal := ${leanBool(p.fatal)}, suggestedActions := [${actions}] }`;
      }),
      ``,
    ].join("\n")
  );

  sections.push(`end FlatpackTables`);
  sections.push(``);
  return sections.join("\n");
}

const generated = generateLeanSource();
const isCheck = process.argv.includes("--check");

if (isCheck) {
  if (!fs.existsSync(outputPath)) {
    console.error(`ERROR: Missing generated Lean file: ${outputPath}`);
    process.exit(1);
  }
  const existing = fs.readFileSync(outputPath, "utf8");
  if (existing !== generated) {
    console.error(
      `ERROR: Lean table drift detected in ${path.relative(repoRoot, outputPath)}.\nRun: node scripts/export_state_tables.mjs`
    );
    process.exit(1);
  }
  console.log(`OK: ${path.relative(repoRoot, outputPath)} matches live canonical-tables.ts`);
} else {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, generated, "utf8");
  console.log(`Generated ${path.relative(repoRoot, outputPath)} (${generated.split("\n").length} lines)`);
}
