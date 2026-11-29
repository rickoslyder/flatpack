import Lean
import FlatpackTables

open Lean Meta Elab Command

private def allowedStandardAxioms : List Name :=
  [``propext, ``Classical.choice, ``Quot.sound]

#eval show CommandElabM Unit from do
  let env ← getEnv
  let allDecls := env.constants.fold (init := ([] : List (Name × ConstantInfo))) fun acc n ci =>
    (n, ci) :: acc
  let mut checkedThms : Nat := 0
  let mut checkedDefs : Nat := 0
  for (name, cinfo) in allDecls do
    if name.getRoot == `FlatpackTables && !name.isInternal then
      match cinfo with
      | .axiomInfo _ =>
          throwError "AxiomAudit FAILED: forbidden axiom declaration under FlatpackTables: {name}"
      | .opaqueInfo _ =>
          throwError "AxiomAudit FAILED: forbidden opaque declaration under FlatpackTables: {name}"
      | .thmInfo _ =>
          let (_, state) := (CollectAxioms.collect name).run env {}
          for ax in state.axioms do
            if !allowedStandardAxioms.contains ax then
              throwError "AxiomAudit FAILED: theorem {name} depends on non-standard axiom: {ax}"
          checkedThms := checkedThms + 1
      | .defnInfo _ =>
          let (_, state) := (CollectAxioms.collect name).run env {}
          for ax in state.axioms do
            if !allowedStandardAxioms.contains ax then
              throwError "AxiomAudit FAILED: definition {name} depends on non-standard axiom: {ax}"
          checkedDefs := checkedDefs + 1
      | _ => pure ()
  if checkedThms < 25 then
    throwError "AxiomAudit FAILED: expected at least 25 theorems under FlatpackTables, found {checkedThms}"
  IO.println s!"AxiomAudit PASSED: verified {checkedThms} theorems and {checkedDefs} definitions under FlatpackTables; 0 forbidden axioms/opaques."
