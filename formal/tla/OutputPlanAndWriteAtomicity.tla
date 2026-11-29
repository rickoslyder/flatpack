-------------------- MODULE OutputPlanAndWriteAtomicity --------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
  TierCap,
  BugSecondaryCollision,
  BugCountFailedAsOutput,
  BugExceedTierCap,
  BugPartialWriteOnCancel

VARIABLES
  stage,
  planMap,
  pending,
  succeeded,
  failed,
  toWrite,
  plannedWriteOps,
  emittedFiles,
  emittedWriteCount,
  manifestOutputCount,
  manifestFailedCount,
  failuresReportSet

vars == <<stage, planMap, pending, succeeded, failed, toWrite, plannedWriteOps,
          emittedFiles, emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

Inputs == {"f1", "f2", "f3"}
OutputNames == {"n1", "n2", "n2_p1", "n2_p2", "bundle"}
PlanEntryDomain == [names : SUBSET OutputNames, bundled : BOOLEAN]
Stages == {"init", "planned", "processing", "writing", "finalized", "cancelled"}

DefaultPlanEntry == [names |-> {"n1"}, bundled |-> FALSE]

IndivWriteOps(S) ==
  (IF "f1" \in S THEN Cardinality(planMap["f1"].names) ELSE 0) +
  (IF "f2" \in S THEN Cardinality(planMap["f2"].names) ELSE 0) +
  (IF "f3" \in S THEN Cardinality(planMap["f3"].names) ELSE 0)

Init ==
  /\ stage = "init"
  /\ planMap = [f \in Inputs |-> DefaultPlanEntry]
  /\ pending = {}
  /\ succeeded = {}
  /\ failed = {}
  /\ toWrite = {}
  /\ plannedWriteOps = 0
  /\ emittedFiles = {}
  /\ emittedWriteCount = 0
  /\ manifestOutputCount = 0
  /\ manifestFailedCount = 0
  /\ failuresReportSet = {}

\* Phase 1: Planner maps each input file to 1+ output filenames (including chunk expansion & bundles)
BuildPlan ==
  /\ stage = "init"
  /\ stage' = "planned"
  /\ planMap' =
       IF BugSecondaryCollision
       THEN \* Models secondary naming collision: f2 gets suffix n2, colliding with singleton f3=n2
            [f \in Inputs |->
              IF f = "f1" THEN [names |-> {"n1"}, bundled |-> FALSE]
              ELSE [names |-> {"n2"}, bundled |-> FALSE]]
       ELSE IF BugExceedTierCap
            THEN \* Models chunk expansion (f3 -> 2 parts) + unbundled single-file folders (4 > TierCap=3)
                 [f \in Inputs |->
                   IF f = "f1" THEN [names |-> {"n1"}, bundled |-> FALSE]
                   ELSE IF f = "f2" THEN [names |-> {"n2"}, bundled |-> FALSE]
                   ELSE [names |-> {"n2_p1", "n2_p2"}, bundled |-> FALSE]]
            ELSE \* Fixed plan: bundles f1 & f2 into "bundle" while f3 chunks into {"n2_p1","n2_p2"} (3 <= TierCap=3)
                 [f \in Inputs |->
                   IF f \in {"f1", "f2"} THEN [names |-> {"bundle"}, bundled |-> TRUE]
                   ELSE [names |-> {"n2_p1", "n2_p2"}, bundled |-> FALSE]]
  /\ UNCHANGED <<pending, succeeded, failed, toWrite, plannedWriteOps, emittedFiles,
                 emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 2: Enter processing stage with all inputs queued
BeginProcessing ==
  /\ stage = "planned"
  /\ stage' = "processing"
  /\ pending' = Inputs
  /\ UNCHANGED <<planMap, succeeded, failed, toWrite, plannedWriteOps, emittedFiles,
                 emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 3a: Convert one pending input successfully
ProcessFileSuccess ==
  /\ stage = "processing"
  /\ \E f \in pending :
       /\ pending' = pending \ {f}
       /\ succeeded' = succeeded \cup {f}
       /\ UNCHANGED <<stage, planMap, failed, toWrite, plannedWriteOps, emittedFiles,
                      emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 3b: Converter fails on one pending input (recoverable per-file failure)
ProcessFileFailure ==
  /\ stage = "processing"
  /\ \E f \in pending :
       /\ pending' = pending \ {f}
       /\ failed' = failed \cup {f}
       /\ UNCHANGED <<stage, planMap, succeeded, toWrite, plannedWriteOps, emittedFiles,
                      emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 3c: User cancels run mid-processing (must leave no finalized outputs or manifest)
CancelDuringProcessing ==
  /\ stage = "processing"
  /\ pending /= {}
  /\ stage' = "cancelled"
  /\ UNCHANGED <<planMap, pending, succeeded, failed, toWrite, plannedWriteOps, emittedFiles,
                 emittedWriteCount, manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 4: Transition to incremental abortable write stage once all inputs finish processing
BeginWriting ==
  /\ stage = "processing"
  /\ pending = {}
  /\ LET indivSucceeded == {f \in succeeded : ~planMap[f].bundled}
         bundleSucceeded == {f \in succeeded : planMap[f].bundled}
         bundleNames == UNION {planMap[f].names : f \in bundleSucceeded}
         writtenSet == UNION {planMap[f].names : f \in succeeded}
         writeOps == IndivWriteOps(indivSucceeded) + Cardinality(bundleNames)
     IN /\ stage' = "writing"
        /\ toWrite' = writtenSet
        /\ plannedWriteOps' = writeOps
        /\ emittedFiles' = {}
        /\ emittedWriteCount' = 0
        /\ UNCHANGED <<planMap, pending, succeeded, failed, manifestOutputCount,
                       manifestFailedCount, failuresReportSet>>

\* Phase 4a: Incrementally write one output file
WriteOneOutput ==
  /\ stage = "writing"
  /\ toWrite /= {}
  /\ \E out \in toWrite :
       /\ toWrite' = toWrite \ {out}
       /\ emittedFiles' = emittedFiles \cup {out}
       /\ emittedWriteCount' = emittedWriteCount + 1
       /\ UNCHANGED <<stage, planMap, pending, succeeded, failed, plannedWriteOps,
                      manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 4b: User cancels mid-write (fixed writer rolls back partial files; buggy leaves them)
CancelMidWrite ==
  /\ stage = "writing"
  /\ emittedFiles /= {}
  /\ toWrite /= {}
  /\ stage' = "cancelled"
  /\ IF BugPartialWriteOnCancel
     THEN UNCHANGED <<planMap, pending, succeeded, failed, toWrite, plannedWriteOps,
                      emittedFiles, emittedWriteCount, manifestOutputCount,
                      manifestFailedCount, failuresReportSet>>
     ELSE /\ emittedFiles' = {}
          /\ emittedWriteCount' = 0
          /\ toWrite' = {}
          /\ UNCHANGED <<planMap, pending, succeeded, failed, plannedWriteOps,
                         manifestOutputCount, manifestFailedCount, failuresReportSet>>

\* Phase 5: Atomically finalize manifest summary and failure report after all writes complete
FinalizeOutputs ==
  /\ stage = "writing"
  /\ toWrite = {}
  /\ LET recordedOutCount ==
           IF BugCountFailedAsOutput
           THEN Cardinality(emittedFiles) + Cardinality(failed)
           ELSE Cardinality(emittedFiles)
     IN /\ stage' = "finalized"
        /\ emittedWriteCount' = plannedWriteOps
        /\ manifestOutputCount' = recordedOutCount
        /\ manifestFailedCount' = Cardinality(failed)
        /\ failuresReportSet' = failed
        /\ UNCHANGED <<planMap, pending, succeeded, failed, toWrite, plannedWriteOps, emittedFiles>>

Next ==
  \/ BuildPlan
  \/ BeginProcessing
  \/ ProcessFileSuccess
  \/ ProcessFileFailure
  \/ CancelDuringProcessing
  \/ BeginWriting
  \/ WriteOneOutput
  \/ CancelMidWrite
  \/ FinalizeOutputs

Spec == Init /\ [][Next]_vars

\* ==================== Safety Invariants ====================

TypeOK ==
  /\ stage \in Stages
  /\ planMap \in [Inputs -> PlanEntryDomain]
  /\ pending \subseteq Inputs
  /\ succeeded \subseteq Inputs
  /\ failed \subseteq Inputs
  /\ toWrite \subseteq OutputNames
  /\ plannedWriteOps \in 0..(Cardinality(Inputs) * 2)
  /\ emittedFiles \subseteq OutputNames
  /\ emittedWriteCount \in 0..(Cardinality(Inputs) * 2)
  /\ manifestOutputCount \in 0..(Cardinality(Inputs) * 3)
  /\ manifestFailedCount \in 0..Cardinality(Inputs)
  /\ failuresReportSet \subseteq Inputs

\* Every emitted output filename is unique (no non-bundled overwrite collision)
UniqueEmittedFilenames ==
  stage = "finalized" => emittedWriteCount = Cardinality(emittedFiles)

\* Total emitted source files (including chunk parts) never exceeds NotebookLM tier source cap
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

\* Cancelled runs (whether during processing or mid-write) leave ZERO emitted outputs or failure reports
CancelledEmitsNoFinalOutputs ==
  stage = "cancelled" =>
    /\ emittedFiles = {}
    /\ emittedWriteCount = 0
    /\ manifestOutputCount = 0
    /\ failuresReportSet = {}

=============================================================================
