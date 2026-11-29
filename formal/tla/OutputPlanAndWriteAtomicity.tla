-------------------- MODULE OutputPlanAndWriteAtomicity --------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
  TierCap,
  BugSecondaryCollision,
  BugCountFailedAsOutput,
  BugExceedTierCap

VARIABLES
  stage,
  planMap,
  pending,
  succeeded,
  failed,
  emittedFiles,
  emittedWriteCount,
  manifestOutputCount,
  manifestFailedCount,
  failuresReportSet

vars == <<stage, planMap, pending, succeeded, failed, emittedFiles,
          emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

Inputs == {"f1", "f2", "f3"}
OutputNames == {"n1", "n2", "n3", "bundle"}
PlanEntryDomain == [name : OutputNames, bundled : BOOLEAN]
Stages == {"init", "planned", "processing", "finalized", "cancelled"}

DefaultPlanEntry == [name |-> "n1", bundled |-> FALSE]

Init ==
  /\ stage = "init"
  /\ planMap = [f \in Inputs |-> DefaultPlanEntry]
  /\ pending = {}
  /\ succeeded = {}
  /\ failed = {}
  /\ emittedFiles = {}
  /\ emittedWriteCount = 0
  /\ manifestOutputCount = 0
  /\ manifestFailedCount = 0
  /\ failuresReportSet = {}

\* Phase 1: Planner maps each input file to a target output filename and bundle flag
BuildPlan ==
  /\ stage = "init"
  /\ stage' = "planned"
  /\ planMap' =
       IF BugSecondaryCollision
       THEN \* Models secondary naming collision: f2 gets suffix n2, colliding with singleton f3=n2
            [f \in Inputs |->
              IF f = "f1" THEN [name |-> "n1", bundled |-> FALSE]
              ELSE [name |-> "n2", bundled |-> FALSE]]
       ELSE IF BugExceedTierCap
            THEN \* Models unbundled plan exceeding TierCap (3 distinct files > TierCap=2)
                 [f \in Inputs |->
                   IF f = "f1" THEN [name |-> "n1", bundled |-> FALSE]
                   ELSE IF f = "f2" THEN [name |-> "n2", bundled |-> FALSE]
                   ELSE [name |-> "n3", bundled |-> FALSE]]
            ELSE \* Fixed plan: bundles f1 & f2 into "bundle", keeps f3 as "n2" (<= TierCap=2, all unique)
                 [f \in Inputs |->
                   IF f \in {"f1", "f2"} THEN [name |-> "bundle", bundled |-> TRUE]
                   ELSE [name |-> "n2", bundled |-> FALSE]]
  /\ UNCHANGED <<pending, succeeded, failed, emittedFiles, emittedWriteCount,
                 manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 2: Enter processing stage with all inputs queued
BeginProcessing ==
  /\ stage = "planned"
  /\ stage' = "processing"
  /\ pending' = Inputs
  /\ UNCHANGED <<planMap, succeeded, failed, emittedFiles, emittedWriteCount,
                 manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 3a: Convert one pending input successfully
ProcessFileSuccess ==
  /\ stage = "processing"
  /\ \E f \in pending :
       /\ pending' = pending \ {f}
       /\ succeeded' = succeeded \cup {f}
       /\ UNCHANGED <<stage, planMap, failed, emittedFiles, emittedWriteCount,
                      manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 3b: Converter fails on one pending input (recoverable per-file failure)
ProcessFileFailure ==
  /\ stage = "processing"
  /\ \E f \in pending :
       /\ pending' = pending \ {f}
       /\ failed' = failed \cup {f}
       /\ UNCHANGED <<stage, planMap, succeeded, emittedFiles, emittedWriteCount,
                      manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 3c: User cancels run mid-processing (must leave no finalized outputs or manifest)
CancelRun ==
  /\ stage = "processing"
  /\ pending /= {}
  /\ stage' = "cancelled"
  /\ UNCHANGED <<planMap, pending, succeeded, failed, emittedFiles, emittedWriteCount,
                 manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 4: Atomically finalize emitted files, manifest summary, and failure report
FinalizeOutputs ==
  /\ stage = "processing"
  /\ pending = {}
  /\ LET indivSucceeded == {f \in succeeded : ~planMap[f].bundled}
         bundleSucceeded == {f \in succeeded : planMap[f].bundled}
         bundleNames == {planMap[f].name : f \in bundleSucceeded}
         writtenSet == {planMap[f].name : f \in succeeded}
         writeOps == Cardinality(indivSucceeded) + Cardinality(bundleNames)
         recordedOutCount ==
           IF BugCountFailedAsOutput
           THEN Cardinality(writtenSet) + Cardinality(failed)
           ELSE Cardinality(writtenSet)
     IN /\ stage' = "finalized"
        /\ emittedFiles' = writtenSet
        /\ emittedWriteCount' = writeOps
        /\ manifestOutputCount' = recordedOutCount
        /\ manifestFailedCount' = Cardinality(failed)
        /\ failuresReportSet' = failed
        /\ UNCHANGED <<planMap, pending, succeeded, failed>>

Next ==
  \/ BuildPlan
  \/ BeginProcessing
  \/ ProcessFileSuccess
  \/ ProcessFileFailure
  \/ CancelRun
  \/ FinalizeOutputs

Spec == Init /\ [][Next]_vars

\* ==================== Safety Invariants ====================

TypeOK ==
  /\ stage \in Stages
  /\ planMap \in [Inputs -> PlanEntryDomain]
  /\ pending \subseteq Inputs
  /\ succeeded \subseteq Inputs
  /\ failed \subseteq Inputs
  /\ emittedFiles \subseteq OutputNames
  /\ emittedWriteCount \in 0..Cardinality(Inputs)
  /\ manifestOutputCount \in 0..(Cardinality(Inputs) * 2)
  /\ manifestFailedCount \in 0..Cardinality(Inputs)
  /\ failuresReportSet \subseteq Inputs

\* Every emitted output filename is unique (no non-bundled overwrite collision)
UniqueEmittedFilenames ==
  stage = "finalized" => emittedWriteCount = Cardinality(emittedFiles)

\* Total emitted source files never exceeds the NotebookLM tier source cap
OutputsWithinTierCap ==
  stage = "finalized" => Cardinality(emittedFiles) <= TierCap

\* Manifest counts and failure report match actual emitted files and failed inputs exactly
ManifestMatchesEmittedAndFailures ==
  stage = "finalized" =>
    /\ manifestOutputCount = Cardinality(emittedFiles)
    /\ manifestFailedCount = Cardinality(failed)
    /\ failuresReportSet = failed
    /\ succeeded \cap failed = {}
    /\ succeeded \cup failed = Inputs

\* Cancelled runs emit no finalized outputs or failure report
CancelledEmitsNoFinalOutputs ==
  stage = "cancelled" =>
    /\ emittedFiles = {}
    /\ emittedWriteCount = 0
    /\ manifestOutputCount = 0
    /\ failuresReportSet = {}

=============================================================================
