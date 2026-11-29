---------------------- MODULE PipelineSessionLifecycle ----------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxGen,
  BugSkipGenGuard,
  BugSkipAbortPrev,
  BugAllowCancelResurrect,
  BugRetryDeadlock

VARIABLES
  phase,
  currentGen,
  activeWorkers,
  previewGen,
  resultsGen,
  resultsOwnerGen,
  cancelledGen

vars == <<phase, currentGen, activeWorkers, previewGen, resultsGen, resultsOwnerGen, cancelledGen>>

Phases == {"input", "scanning", "preview", "processing", "results", "cancelled", "failed"}
WorkerKinds == {"scan", "process"}
WorkerDomain == [kind : WorkerKinds, gen : 1..MaxGen, aborted : BOOLEAN]

AbortAll(ws) == { [w EXCEPT !.aborted = TRUE] : w \in ws }

Init ==
  /\ phase = "input"
  /\ currentGen = 0
  /\ activeWorkers = {}
  /\ previewGen = 0
  /\ resultsGen = 0
  /\ resultsOwnerGen = 0
  /\ cancelledGen = 0

\* User selects a folder to scan from any non-active phase
UserSelectFolder ==
  /\ phase \in {"input", "preview", "results", "cancelled", "failed"}
  /\ currentGen < MaxGen
  /\ LET nextGen == currentGen + 1
         keptWorkers == IF BugSkipAbortPrev THEN activeWorkers ELSE AbortAll(activeWorkers)
     IN /\ currentGen' = nextGen
        /\ phase' = "scanning"
        /\ activeWorkers' = keptWorkers \cup {[kind |-> "scan", gen |-> nextGen, aborted |-> FALSE]}
        /\ previewGen' = 0
        /\ resultsGen' = 0
        /\ resultsOwnerGen' = 0
        /\ cancelledGen' = 0

\* User triggers another folder select while a scan is already running (tests abort-previous)
UserRestartScanWhileScanning ==
  /\ phase = "scanning"
  /\ currentGen < MaxGen
  /\ LET nextGen == currentGen + 1
         keptWorkers == IF BugSkipAbortPrev THEN activeWorkers ELSE AbortAll(activeWorkers)
     IN /\ currentGen' = nextGen
        /\ phase' = "scanning"
        /\ activeWorkers' = keptWorkers \cup {[kind |-> "scan", gen |-> nextGen, aborted |-> FALSE]}
        /\ previewGen' = 0
        /\ resultsGen' = 0
        /\ resultsOwnerGen' = 0
        /\ cancelledGen' = 0

\* Async scan worker completes
WorkerFinishScan ==
  \E w \in activeWorkers :
    /\ w.kind = "scan"
    /\ activeWorkers' = activeWorkers \ {w}
    /\ IF BugSkipGenGuard /\ w.gen /= currentGen
       THEN \* Buggy stale write: clobbers current phase/preview with stale generation
            /\ phase' = "preview"
            /\ previewGen' = w.gen
            /\ UNCHANGED <<currentGen, resultsGen, resultsOwnerGen, cancelledGen>>
       ELSE IF w.gen = currentGen /\ ~w.aborted /\ phase = "scanning"
            THEN /\ phase' = "preview"
                 /\ previewGen' = w.gen
                 /\ UNCHANGED <<currentGen, resultsGen, resultsOwnerGen, cancelledGen>>
            ELSE \* Stale or aborted scan completion is safely dropped
                 UNCHANGED <<phase, currentGen, previewGen, resultsGen, resultsOwnerGen, cancelledGen>>

\* Async scan worker fails for current active scan
WorkerFailScan ==
  \E w \in activeWorkers :
    /\ w.kind = "scan"
    /\ w.gen = currentGen
    /\ ~w.aborted
    /\ phase = "scanning"
    /\ activeWorkers' = activeWorkers \ {w}
    /\ phase' = "failed"
    /\ UNCHANGED <<currentGen, previewGen, resultsGen, resultsOwnerGen, cancelledGen>>

\* User confirms processing from preview
UserStartProcessing ==
  /\ phase = "preview"
  /\ previewGen = currentGen
  /\ currentGen < MaxGen
  /\ LET nextGen == currentGen + 1
         keptWorkers == IF BugSkipAbortPrev THEN activeWorkers ELSE AbortAll(activeWorkers)
     IN /\ currentGen' = nextGen
        /\ phase' = "processing"
        /\ activeWorkers' = keptWorkers \cup {[kind |-> "process", gen |-> nextGen, aborted |-> FALSE]}
        /\ resultsGen' = 0
        /\ resultsOwnerGen' = 0
        /\ cancelledGen' = 0
        /\ UNCHANGED <<previewGen>>

\* User retries processing from cancelled or failed when a valid scanned preview plan exists
UserRetryProcessing ==
  /\ phase \in {"cancelled", "failed"}
  /\ previewGen > 0
  /\ currentGen < MaxGen
  /\ LET nextGen == currentGen + 1
         keptWorkers == IF BugSkipAbortPrev THEN activeWorkers ELSE AbortAll(activeWorkers)
     IN /\ currentGen' = nextGen
        /\ phase' = IF BugRetryDeadlock THEN phase ELSE "processing"
        /\ activeWorkers' = keptWorkers \cup {[kind |-> "process", gen |-> nextGen, aborted |-> FALSE]}
        /\ resultsGen' = 0
        /\ resultsOwnerGen' = 0
        /\ cancelledGen' = 0
        /\ UNCHANGED <<previewGen>>

\* Async processing worker completes
WorkerFinishProcess ==
  \E w \in activeWorkers :
    /\ w.kind = "process"
    /\ activeWorkers' = activeWorkers \ {w}
    /\ IF BugAllowCancelResurrect /\ phase = "cancelled"
       THEN \* Buggy timer resurrection: cancelled run forced into results
            /\ phase' = "results"
            /\ resultsGen' = w.gen
            /\ resultsOwnerGen' = currentGen
            /\ UNCHANGED <<currentGen, previewGen, cancelledGen>>
       ELSE IF BugSkipGenGuard /\ w.gen /= currentGen
            THEN \* Buggy stale write: older worker overwrites newer session
                 /\ phase' = "results"
                 /\ resultsGen' = w.gen
                 /\ resultsOwnerGen' = currentGen
                 /\ UNCHANGED <<currentGen, previewGen, cancelledGen>>
            ELSE IF w.gen = currentGen /\ ~w.aborted /\ phase = "processing"
                 THEN /\ phase' = "results"
                      /\ resultsGen' = w.gen
                      /\ resultsOwnerGen' = currentGen
                      /\ UNCHANGED <<currentGen, previewGen, cancelledGen>>
                 ELSE \* Stale or aborted completion safely dropped
                      UNCHANGED <<phase, currentGen, previewGen, resultsGen, resultsOwnerGen, cancelledGen>>

\* Async processing worker fails for current active run
WorkerFailProcess ==
  \E w \in activeWorkers :
    /\ w.kind = "process"
    /\ w.gen = currentGen
    /\ ~w.aborted
    /\ phase = "processing"
    /\ activeWorkers' = activeWorkers \ {w}
    /\ phase' = "failed"
    /\ UNCHANGED <<currentGen, previewGen, resultsGen, resultsOwnerGen, cancelledGen>>

\* User cancels active scanning or processing run
UserCancel ==
  /\ phase \in {"scanning", "processing"}
  /\ currentGen < MaxGen
  /\ IF BugAllowCancelResurrect
     THEN \* Buggy cancel: forgets to invalidate generation or clear active worker timer
          /\ phase' = "cancelled"
          /\ cancelledGen' = currentGen
          /\ UNCHANGED <<currentGen, activeWorkers, previewGen, resultsGen, resultsOwnerGen>>
     ELSE LET nextGen == currentGen + 1
          IN /\ currentGen' = nextGen
             /\ phase' = "cancelled"
             /\ activeWorkers' = AbortAll(activeWorkers)
             /\ cancelledGen' = nextGen
             /\ UNCHANGED <<previewGen, resultsGen, resultsOwnerGen>>

\* User resets back to input screen
UserResetToInput ==
  /\ phase \in {"preview", "results", "cancelled", "failed"}
  /\ phase' = "input"
  /\ activeWorkers' = AbortAll(activeWorkers)
  /\ previewGen' = 0
  /\ resultsGen' = 0
  /\ resultsOwnerGen' = 0
  /\ cancelledGen' = 0
  /\ UNCHANGED <<currentGen>>

Next ==
  \/ UserSelectFolder
  \/ UserRestartScanWhileScanning
  \/ WorkerFinishScan
  \/ WorkerFailScan
  \/ UserStartProcessing
  \/ UserRetryProcessing
  \/ WorkerFinishProcess
  \/ WorkerFailProcess
  \/ UserCancel
  \/ UserResetToInput

Spec == Init /\ [][Next]_vars

\* ==================== Safety Invariants ====================

TypeOK ==
  /\ phase \in Phases
  /\ currentGen \in 0..MaxGen
  /\ activeWorkers \subseteq WorkerDomain
  /\ previewGen \in 0..MaxGen
  /\ resultsGen \in 0..MaxGen
  /\ resultsOwnerGen \in 0..MaxGen
  /\ cancelledGen \in 0..MaxGen

\* At most one non-aborted worker may ever be active concurrently
NoDualActiveWorkers ==
  Cardinality({w \in activeWorkers : ~w.aborted}) <= 1

\* Displayed preview and results MUST belong strictly to the current generation
NoStaleGenerationOverwrite ==
  /\ (phase = "preview" => (previewGen = currentGen /\ previewGen > 0))
  /\ (phase = "results" => (resultsGen = currentGen /\ resultsGen = resultsOwnerGen /\ resultsGen > 0))

\* A cancelled run can never be resurrected into results without starting a new run
CancelledNeverResurrects ==
  (cancelledGen = currentGen /\ cancelledGen > 0) => phase /= "results"

\* Every non-aborted background worker MUST correspond to its live active UI phase
\* (catches retry-after-cancel/fail deadlock where a worker runs invisibly while UI stays wedged)
ActiveWorkerMatchesPhase ==
  \A w \in activeWorkers :
    ~w.aborted =>
      \/ (w.kind = "scan" /\ phase = "scanning")
      \/ (w.kind = "process" /\ phase = "processing")

=============================================================================
