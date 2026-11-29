import Lean
import FlatpackTables

open Lean Meta Elab Command

private def allowedStandardAxioms : List Name :=
  [``propext, ``Classical.choice, ``Quot.sound]

private def hasAtComponent : Name → Bool
  | .anonymous => false
  | .str parent s => s == "_at" || hasAtComponent parent
  | .num parent _ => hasAtComponent parent

private def isLcnfStageDef (name : Name) : Bool :=
  match name with
  | .str _ s => s == "_cstage1" || s == "_cstage2"
  | _ => false

private def isLcnfSpecStub (name : Name) (ai : AxiomVal) : Bool :=
  match name with
  | .str parent s => ai.isUnsafe && s.startsWith "_spec_" && hasAtComponent parent
  | _ => false

private def requiredUserTheorems : List Name :=
  [ `FlatpackTables.allSessionPhases_complete
  , `FlatpackTables.allPipelineStages_complete
  , `FlatpackTables.allNotebookTiers_complete
  , `FlatpackTables.allFileTiers_complete
  , `FlatpackTables.allFileActions_complete
  , `FlatpackTables.allConverterKinds_complete
  , `FlatpackTables.allErrorCodes_complete
  , `FlatpackTables.allErrorSeverities_complete
  , `FlatpackTables.allErrorActions_complete
  , `FlatpackTables.session_active_terminal_disjoint
  , `FlatpackTables.session_no_self_loops
  , `FlatpackTables.session_input_only_starts_scan
  , `FlatpackTables.session_active_can_cancel_and_fail
  , `FlatpackTables.session_terminal_cannot_jump_to_results
  , `FlatpackTables.session_results_cannot_jump_to_processing
  , `FlatpackTables.session_retry_from_cancelled_and_failed
  , `FlatpackTables.pipeline_active_terminal_disjoint
  , `FlatpackTables.pipeline_no_self_loops
  , `FlatpackTables.pipeline_active_transitions_strictly_forward
  , `FlatpackTables.pipeline_active_can_cancel_and_error
  , `FlatpackTables.pipeline_terminal_isolation_no_resurrection
  , `FlatpackTables.tier_limits_positive_and_monotone
  , `FlatpackTables.chunk_threshold_strictly_below_tier_word_limits
  , `FlatpackTables.chunker_and_filename_limits_sound
  , `FlatpackTables.zip_safety_limits_sound
  , `FlatpackTables.extensions_supported_and_binary_disjoint
  , `FlatpackTables.extension_tables_have_unique_keys
  , `FlatpackTables.extension_tier_converter_routing_sound
  , `FlatpackTables.extension_code_data_exclusivity_and_default_action
  , `FlatpackTables.error_policy_fatal_recoverable_partition
  , `FlatpackTables.error_policy_fatal_is_critical_abort_only
  , `FlatpackTables.error_policy_recoverable_always_allows_skip
  ]

#eval show CommandElabM Unit from do
  let env ← getEnv
  let allDecls := env.constants.fold (init := ([] : List (Name × ConstantInfo))) fun acc n ci =>
    (n, ci) :: acc

  let mut totalProjectThms : Nat := 0
  let mut userTheoremsCount : Nat := 0
  let mut checkedDefs : Nat := 0

  -- Audit EVERY declaration owned by ANY FlatpackTables* module via env.getModuleIdxFor?.
  -- Strictly catches _private.*, root/foreign-namespace declarations, .axiomInfo, and .opaqueInfo.
  for (name, cinfo) in allDecls do
    match env.getModuleIdxFor? name with
    | none => pure ()
    | some modIdx =>
        let modName := env.header.moduleNames[modIdx.toNat]!
        if modName.getRoot == `FlatpackTables then
          match cinfo with
          | .axiomInfo ai =>
              if !isLcnfSpecStub name ai then
                throwError "AxiomAudit FAILED: forbidden axiom declaration in module {modName}: {name}"
          | .opaqueInfo _ =>
              throwError "AxiomAudit FAILED: forbidden opaque declaration in module {modName}: {name}"
          | .thmInfo _ =>
              let (_, state) := (CollectAxioms.collect name).run env {}
              for ax in state.axioms do
                if !allowedStandardAxioms.contains ax then
                  throwError "AxiomAudit FAILED: theorem {name} (module {modName}) depends on non-standard axiom: {ax}"
              totalProjectThms := totalProjectThms + 1
              if modName == `FlatpackTables.Theorems && !name.isInternal then
                userTheoremsCount := userTheoremsCount + 1
          | .defnInfo _ =>
              if !isLcnfStageDef name then
                let (_, state) := (CollectAxioms.collect name).run env {}
                for ax in state.axioms do
                  if !allowedStandardAxioms.contains ax then
                    throwError "AxiomAudit FAILED: definition {name} (module {modName}) depends on non-standard axiom: {ax}"
                checkedDefs := checkedDefs + 1
          | _ => pure ()

  -- Verify strict user-theorem floor specifically on FlatpackTables.Theorems (not Generated.lean bloat)
  if userTheoremsCount < 25 then
    throwError "AxiomAudit FAILED: expected at least 25 user theorems in FlatpackTables.Theorems, found {userTheoremsCount}"

  -- Verify every required user theorem exists in FlatpackTables.Theorems with zero non-standard axioms
  for reqName in requiredUserTheorems do
    match env.find? reqName with
    | some (.thmInfo _) =>
        match env.getModuleIdxFor? reqName with
        | some modIdx =>
            let modName := env.header.moduleNames[modIdx.toNat]!
            if modName != `FlatpackTables.Theorems then
              throwError "AxiomAudit FAILED: required theorem {reqName} belongs to unexpected module {modName}"
        | none =>
            throwError "AxiomAudit FAILED: required theorem {reqName} has no owning module"
        let (_, state) := (CollectAxioms.collect reqName).run env {}
        for ax in state.axioms do
          if !allowedStandardAxioms.contains ax then
            throwError "AxiomAudit FAILED: required theorem {reqName} depends on non-standard axiom: {ax}"
    | _ =>
        throwError "AxiomAudit FAILED: missing required user theorem: {reqName}"

  IO.println s!"AxiomAudit PASSED: verified {userTheoremsCount} user theorems in FlatpackTables.Theorems ({totalProjectThms} total project theorems, {checkedDefs} definitions across FlatpackTables*); 0 forbidden axioms/opaques."
