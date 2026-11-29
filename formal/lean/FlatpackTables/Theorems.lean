import FlatpackTables.Generated

namespace FlatpackTables

/-- Pure computable uniqueness predicate for string lists. -/
def allStringsUnique : List String → Bool
  | [] => true
  | x :: xs => (!xs.contains x) && allStringsUnique xs

/-- Canonical progress rank for active pipeline stages. -/
def pipelineStageRank : PipelineStage → Nat
  | .idle => 0
  | .scanning => 1
  | .analyzing => 2
  | .planning => 3
  | .processing => 4
  | .writing => 5
  | .complete => 6
  | .error => 7
  | .cancelled => 8

-- ============================================================================
-- 1. Constructor-List Completeness Proofs (9 Theorems)
-- ============================================================================

theorem allSessionPhases_complete : ∀ x : SessionPhase, x ∈ allSessionPhases := by
  intro x; cases x <;> decide

theorem allPipelineStages_complete : ∀ x : PipelineStage, x ∈ allPipelineStages := by
  intro x; cases x <;> decide

theorem allNotebookTiers_complete : ∀ x : NotebookTier, x ∈ allNotebookTiers := by
  intro x; cases x <;> decide

theorem allFileTiers_complete : ∀ x : FileTier, x ∈ allFileTiers := by
  intro x; cases x <;> decide

theorem allFileActions_complete : ∀ x : FileAction, x ∈ allFileActions := by
  intro x; cases x <;> decide

theorem allConverterKinds_complete : ∀ x : ConverterKind, x ∈ allConverterKinds := by
  intro x; cases x <;> decide

theorem allErrorCodes_complete : ∀ x : FlatpackErrorCode, x ∈ allErrorCodes := by
  intro x; cases x <;> decide

theorem allErrorSeverities_complete : ∀ x : ErrorSeverity, x ∈ allErrorSeverities := by
  intro x; cases x <;> decide

theorem allErrorActions_complete : ∀ x : ErrorAction, x ∈ allErrorActions := by
  intro x; cases x <;> decide

-- ============================================================================
-- 2. Session Lifecycle State Machine Invariants (7 Theorems)
-- ============================================================================

theorem session_active_terminal_disjoint :
    ∀ p : SessionPhase, !(p ∈ sessionActivePhases && p ∈ sessionTerminalPhases) := by
  intro p; cases p <;> decide

theorem session_no_self_loops :
    ∀ p : SessionPhase, sessionCanTransition p p = false := by
  intro p; cases p <;> decide

theorem session_input_only_starts_scan :
    ∀ p : SessionPhase, sessionCanTransition .input p = true → p = .scanning := by
  intro p; cases p <;> decide

theorem session_active_can_cancel_and_fail :
    ∀ p : SessionPhase,
      p ∈ sessionActivePhases →
        sessionCanTransition p .cancelled = true ∧ sessionCanTransition p .failed = true := by
  intro p; cases p <;> decide

theorem session_terminal_cannot_jump_to_results :
    ∀ s : SessionPhase,
      s ∈ sessionTerminalPhases →
        sessionCanTransition s .results = false := by
  intro s; cases s <;> decide

theorem session_results_cannot_jump_to_processing :
    sessionCanTransition .results .processing = false := by
  decide

theorem session_retry_from_cancelled_and_failed :
    sessionCanTransition .cancelled .processing = true ∧
    sessionCanTransition .failed .processing = true ∧
    sessionCanTransition .cancelled .preview = true ∧
    sessionCanTransition .failed .preview = true := by
  decide

-- ============================================================================
-- 3. Pipeline Stage DAG & Terminal Isolation Invariants (5 Theorems)
-- ============================================================================

theorem pipeline_active_terminal_disjoint :
    ∀ s : PipelineStage, !(s ∈ pipelineActiveStages && s ∈ pipelineTerminalStages) := by
  intro s; cases s <;> decide

theorem pipeline_no_self_loops :
    ∀ s : PipelineStage, pipelineCanTransition s s = false := by
  intro s; cases s <;> decide

theorem pipeline_active_transitions_strictly_forward :
    ∀ s1 s2 : PipelineStage,
      s1 ∈ pipelineActiveStages →
        s2 ∈ pipelineActiveStages →
          pipelineCanTransition s1 s2 = true →
            pipelineStageRank s1 < pipelineStageRank s2 := by
  intro s1 s2; cases s1 <;> cases s2 <;> decide

theorem pipeline_active_can_cancel_and_error :
    ∀ s : PipelineStage,
      s ∈ pipelineActiveStages →
        pipelineCanTransition s .cancelled = true ∧ pipelineCanTransition s .error = true := by
  intro s; cases s <;> decide

theorem pipeline_terminal_isolation_no_resurrection :
    ∀ s t : PipelineStage,
      s ∈ pipelineTerminalStages →
        pipelineCanTransition s t = true →
          (t = .idle ∨ t = .scanning) := by
  intro s t; cases s <;> cases t <;> decide

-- ============================================================================
-- 4. NotebookLM Tier, Chunker & ZIP Safety Limit Invariants (4 Theorems)
-- ============================================================================

theorem tier_limits_positive_and_monotone :
    (∀ t : NotebookTier,
      (tierLimits t).maxSources > 0 ∧
      (tierLimits t).maxWordsPerSource > 0 ∧
      (tierLimits t).maxFileSizePerSource > 0) ∧
    (tierLimits .free).maxSources < (tierLimits .pro).maxSources := by
  constructor
  · intro t; cases t <;> decide
  · decide

theorem chunk_threshold_strictly_below_tier_word_limits :
    ∀ t : NotebookTier,
      processingLimits.chunkThreshold < (tierLimits t).maxWordsPerSource := by
  intro t; cases t <;> decide

theorem chunker_and_filename_limits_sound :
    processingLimits.chunkOverlapWords < processingLimits.minChunkWords ∧
    processingLimits.minChunkWords < processingLimits.chunkThreshold ∧
    processingLimits.maxFilenameBytes = 255 ∧
    processingLimits.maxCharsPerChunk ≥ processingLimits.chunkThreshold * 10 ∧
    processingLimits.webMaxFileSize ≥ (tierLimits .pro).maxFileSizePerSource ∧
    processingLimits.maxDirectoryDepth > 0 ∧
    processingLimits.maxFilesPerBundle > 0 := by
  decide

theorem zip_safety_limits_sound :
    zipSafetyLimits.maxArchiveBytes > 0 ∧
    zipSafetyLimits.maxEntries > 0 ∧
    zipSafetyLimits.maxEntryUncompressedBytes > 0 ∧
    zipSafetyLimits.maxEntryUncompressedBytes ≤ zipSafetyLimits.maxTotalUncompressedBytes ∧
    zipSafetyLimits.maxCompressionRatio > 1 ∧
    zipSafetyLimits.ratioCheckMinBytes > 0 := by
  decide

-- ============================================================================
-- 5. File Classification & Converter Routing Invariants (4 Theorems)
-- ============================================================================

theorem extensions_supported_and_binary_disjoint :
    extensionPolicyEntries.all (fun e => !binaryUnsupportedExtensions.contains e.extension) = true := by
  decide

theorem extension_tables_have_unique_keys :
    allStringsUnique (extensionPolicyEntries.map (fun e => e.extension)) = true ∧
    allStringsUnique binaryUnsupportedExtensions = true := by
  decide

theorem extension_tier_converter_routing_sound :
    extensionPolicyEntries.all (fun e =>
      match e.tier with
      | .passthrough => e.converter == .text
      | .ocr => e.converter == .ocr
      | .conversion => e.converter != .text && e.converter != .ocr
      | .unsupported => false
    ) = true := by
  decide

theorem extension_code_data_exclusivity_and_default_action :
    extensionPolicyEntries.all (fun e =>
      !(e.isCode && e.isData) &&
      (!(e.isCode || e.isData) || e.tier == .passthrough)
    ) = true ∧
    (∀ t : FileTier,
      (t = .unsupported → fileTierDefaultAction t = .fail) ∧
      (t ≠ .unsupported → fileTierDefaultAction t ≠ .fail ∧ fileTierDefaultAction t ≠ .skip)) := by
  constructor
  · decide
  · intro t; cases t <;> decide

-- ============================================================================
-- 6. Error Severity & Recovery Policy Invariants (3 Theorems)
-- ============================================================================

theorem error_policy_fatal_recoverable_partition :
    ∀ c : FlatpackErrorCode,
      (errorPolicy c).fatal = !(errorPolicy c).recoverable ∧
      (errorPolicy c).suggestedActions.length > 0 := by
  intro c; cases c <;> decide

theorem error_policy_fatal_is_critical_abort_only :
    ∀ c : FlatpackErrorCode,
      (errorPolicy c).fatal = true →
        (errorPolicy c).defaultSeverity = .critical ∧
        (errorPolicy c).suggestedActions = [.abort] := by
  intro c; cases c <;> decide

theorem error_policy_recoverable_always_allows_skip :
    ∀ c : FlatpackErrorCode,
      (errorPolicy c).recoverable = true →
        .skip ∈ (errorPolicy c).suggestedActions := by
  intro c; cases c <;> decide

end FlatpackTables
