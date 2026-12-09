---- MODULE AgUiApproval ----
\* Sigil AG-UI projection (docs/superpowers/specs/2026-11-21-sigil-ag-ui-projection-design.md).
\* The first state machine models one gated envelope and client. The second
\* models multiple interrupts and clients resuming the same thread. Clients
\* 1..MaxClients-1 are the approver's (the human who owns the requesting
\* endpoint); the last client is another room member or an agent (issue 372).
\* Only the approver's clients get interrupt details and resume; the other
\* client sees the action named and its run streams on to the result.
\* The worker's envelope consumes the approval in the relay risk gate.
\* The AG-UI client only observes and resumes; resume never consumes.
\* Fixed = TRUE models the proposed relay: an identical envelope retry returns the
\* original acceptance, and a resume after consumption replays the stored result.
\* Fixed = FALSE models the relay as it is on main (2026-11-21).
EXTENDS Naturals

CONSTANTS MaxRuns, MaxInterrupts, MaxClients, Fixed

VARIABLES
  run,        \* current AG-UI run number (0 = none yet)
  phase,      \* "idle" | "streaming" | "interrupted" | "done" | "error" | "truncated"
  decision,   \* "none" | "pending" | "approved" | "expired" | "consumed" | "cancelled"
  consumes,   \* approvals consumed by the risk gate
  toolRuns,   \* times the gated envelope was accepted (its effect happened)
  workerRetries,   \* identical envelope retries the worker sent
  workerRejected,  \* an identical retry of an accepted envelope got APPROVAL_REQUIRED
  resultShown,     \* client was told the gated action's result
  terminals,  \* run -> terminal events emitted
  cut,        \* runs whose stream was cut before a terminal event
  outcome,    \* client belief: "none" | "success" | "interrupt" | "error" | "truncated"
  multiRequested, multiDecision, multiEffects, multiResumed, multiRunState,
  multiResults, multiPartialRejected, multiPendingRejected,
  multiShown,      \* client -> interrupts whose details (args, id, approval URL) it got
  multiHeld,       \* clients that saw the held action named, with no details
  multiBystanderRefused  \* bystander clients whose resume was refused as unknown

oldVars == <<run, phase, decision, consumes, toolRuns, workerRetries, workerRejected, resultShown, terminals, cut, outcome>>
multiVars == <<multiRequested, multiDecision, multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, multiPendingRejected, multiShown, multiHeld, multiBystanderRefused>>
viewVars == <<multiShown, multiHeld, multiBystanderRefused>>
vars == <<oldVars, multiVars>>
Runs == 1..MaxRuns
Interrupts == 1..MaxInterrupts
Clients == 1..MaxClients
Approvers == 1..(MaxClients - 1)
Bystanders == Clients \ Approvers
worker == <<consumes, toolRuns, workerRetries, workerRejected>>

Init ==
  /\ run = 0 /\ phase = "idle" /\ decision = "none"
  /\ consumes = 0 /\ toolRuns = 0 /\ workerRetries = 0 /\ workerRejected = FALSE
  /\ resultShown = FALSE
  /\ terminals = [r \in Runs |-> 0] /\ cut = {} /\ outcome = "none"
  /\ multiRequested = FALSE
  /\ multiDecision = [i \in Interrupts |-> "none"]
  /\ multiEffects = [i \in Interrupts |-> 0]
  /\ multiResumed = {}
  /\ multiRunState = [c \in Clients |-> "idle"]
  /\ multiResults = [c \in Clients |-> {}]
  /\ multiPartialRejected = {}
  /\ multiPendingRejected = {}
  /\ multiShown = [c \in Clients |-> {}]
  /\ multiHeld = {}
  /\ multiBystanderRefused = {}

Emit(r) == terminals' = [terminals EXCEPT ![r] = @ + 1]

ClientStartsRun ==
  /\ phase = "idle"
  /\ run' = 1 /\ phase' = "streaming"
  /\ UNCHANGED <<decision, worker, resultShown, terminals, cut, outcome>>

\* Worker asks for approval: relay creates a challenge; stream emits the interrupt and ends the run.
WorkerRequestsApproval ==
  /\ phase = "streaming" /\ decision = "none"
  /\ decision' = "pending" /\ phase' = "interrupted" /\ outcome' = "interrupt" /\ Emit(run)
  /\ UNCHANGED <<run, worker, resultShown, cut>>

HumanApproves ==
  /\ decision = "pending"
  /\ decision' = "approved"
  /\ UNCHANGED <<run, phase, worker, resultShown, terminals, cut, outcome>>

\* Challenge and decision share one expires_at.
ApprovalExpires ==
  /\ decision \in {"pending", "approved"}
  /\ decision' = "expired"
  /\ UNCHANGED <<run, phase, worker, resultShown, terminals, cut, outcome>>

\* Worker submits the gated envelope; risk gate consumes the approval. Independent of the client.
WorkerSubmitsEnvelope ==
  /\ decision = "approved"
  /\ decision' = "consumed" /\ consumes' = consumes + 1 /\ toolRuns' = toolRuns + 1
  /\ resultShown' = (phase = "streaming" \/ resultShown)
  /\ UNCHANGED <<run, phase, workerRetries, workerRejected, terminals, cut, outcome>>

\* Worker's HTTP call timed out; it resends the identical envelope (same idempotency key and bytes).
WorkerRetriesEnvelope ==
  /\ decision = "consumed" /\ workerRetries = 0
  /\ workerRetries' = 1
  /\ workerRejected' = ~Fixed
  /\ UNCHANGED <<run, phase, decision, consumes, toolRuns, resultShown, terminals, cut, outcome>>

\* Client resumes on a new run. Relay reads decision state; never consumes.
ClientResumes ==
  /\ phase = "interrupted" /\ run < MaxRuns
  /\ run' = run + 1
  /\ \/ /\ decision = "approved"                 \* approved, worker not yet in: wait for it
        /\ phase' = "streaming" /\ outcome' = "none"
        /\ UNCHANGED <<decision, resultShown, terminals>>
     \/ /\ decision = "consumed"                 \* already accepted: show stored result
        /\ phase' = "streaming" /\ outcome' = "none" /\ resultShown' = TRUE
        /\ UNCHANGED <<decision, terminals>>
     \/ /\ decision = "expired"                  \* approval can no longer be used: RUN_ERROR
        /\ phase' = "error" /\ outcome' = "error"
        /\ terminals' = [terminals EXCEPT ![run + 1] = @ + 1]
        /\ UNCHANGED <<decision, resultShown>>
  /\ UNCHANGED <<worker, cut>>

\* A resume while the approval is still pending is refused (409); no run starts, interrupt stays open.
ClientResumesTooEarly ==
  /\ phase = "interrupted" /\ decision = "pending"
  /\ UNCHANGED vars

\* Client cancels the interrupt (resume status cancelled). Relay revokes the challenge and any
\* unused decision in the same transaction the risk gate locks, so a later approve or envelope fails.
ClientCancels ==
  /\ phase = "interrupted" /\ run < MaxRuns /\ decision \in {"pending", "approved"}
  /\ run' = run + 1
  /\ decision' = "cancelled" /\ phase' = "error" /\ outcome' = "error"
  /\ terminals' = [terminals EXCEPT ![run + 1] = @ + 1]
  /\ UNCHANGED <<worker, resultShown, cut>>

\* While waiting for the worker, the approval runs out: RUN_ERROR.
WaitExpires ==
  /\ phase = "streaming" /\ decision = "expired" /\ run > 1
  /\ phase' = "error" /\ outcome' = "error" /\ Emit(run)
  /\ UNCHANGED <<run, decision, worker, resultShown, cut>>

AgentFinishes ==
  /\ phase = "streaming"
  /\ \/ decision = "none"
     \/ decision = "consumed" /\ resultShown
  /\ phase' = "done" /\ outcome' = "success" /\ Emit(run)
  /\ UNCHANGED <<run, decision, worker, resultShown, cut>>

StreamDrops ==
  /\ phase = "streaming"
  /\ phase' = "truncated" /\ outcome' = "truncated" /\ cut' = cut \cup {run}
  /\ UNCHANGED <<run, decision, worker, resultShown, terminals>>

\* Client resends the same resume after a cut stream.
ClientRetriesAfterDrop ==
  /\ phase = "truncated" /\ run < MaxRuns /\ decision # "none"
  /\ run' = run + 1
  /\ IF decision = "consumed" /\ Fixed
       THEN /\ phase' = "streaming" /\ outcome' = "none" /\ resultShown' = TRUE
            /\ UNCHANGED terminals
       ELSE IF decision = "approved"
         THEN /\ phase' = "streaming" /\ outcome' = "none"
              /\ UNCHANGED <<terminals, resultShown>>
         ELSE /\ phase' = "error" /\ outcome' = "error"
              /\ terminals' = [terminals EXCEPT ![run + 1] = @ + 1]
              /\ UNCHANGED resultShown
  /\ UNCHANGED <<decision, worker, cut>>

Idle ==
  /\ \/ phase \in {"done", "error"}
     \/ phase = "truncated" /\ (run = MaxRuns \/ decision = "none")
     \/ phase = "interrupted" /\ run = MaxRuns
  /\ UNCHANGED vars

OldNext ==
  \/ ClientStartsRun \/ WorkerRequestsApproval \/ HumanApproves \/ ApprovalExpires
  \/ WorkerSubmitsEnvelope \/ WorkerRetriesEnvelope
  \/ ClientResumes \/ ClientResumesTooEarly \/ ClientCancels \/ WaitExpires \/ AgentFinishes
  \/ StreamDrops \/ ClientRetriesAfterDrop \/ Idle

MultiRequest ==
  /\ ~multiRequested
  /\ multiRequested' = TRUE
  /\ multiDecision' = [i \in Interrupts |-> "pending"]
  /\ UNCHANGED <<multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, multiPendingRejected, viewVars>>

MultiApprove(i) ==
  /\ multiRequested /\ i \in Interrupts /\ multiDecision[i] = "pending"
  /\ multiDecision' = [multiDecision EXCEPT ![i] = "approved"]
  /\ UNCHANGED <<multiRequested, multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, multiPendingRejected, viewVars>>

MultiCancel(i) ==
  /\ multiRequested /\ i \in Interrupts /\ multiDecision[i] \in {"pending", "approved"}
  /\ multiDecision' = [multiDecision EXCEPT ![i] = "cancelled"]
  /\ UNCHANGED <<multiRequested, multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, multiPendingRejected, viewVars>>

MultiExpire(i) ==
  /\ multiRequested /\ i \in Interrupts /\ multiDecision[i] \in {"pending", "approved"}
  /\ multiDecision' = [multiDecision EXCEPT ![i] = "expired"]
  /\ UNCHANGED <<multiRequested, multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, multiPendingRejected, viewVars>>

MultiConsume(i) ==
  /\ multiRequested /\ i \in Interrupts /\ multiDecision[i] = "approved"
  /\ multiDecision' = [multiDecision EXCEPT ![i] = "consumed"]
  /\ multiEffects' = [multiEffects EXCEPT ![i] = @ + 1]
  /\ multiResults' = [c \in Clients |-> IF c \in multiResumed \/ (c \in multiHeld /\ multiRunState[c] = "streaming") THEN multiResults[c] \cup {i} ELSE multiResults[c]]
  /\ UNCHANGED <<multiRequested, multiResumed, multiRunState, multiPartialRejected, multiPendingRejected, viewVars>>

MultiPartialResume(c) ==
  /\ multiRequested /\ c \in Approvers /\ multiRunState[c] = "idle"
  /\ multiPartialRejected' = multiPartialRejected \cup {c}
  /\ multiRunState' = [multiRunState EXCEPT ![c] = "error"]
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiResumed, multiResults, multiPendingRejected, viewVars>>

MultiResumePending(c) ==
  /\ multiRequested /\ c \in Approvers /\ multiRunState[c] = "idle"
  /\ \E i \in Interrupts : multiDecision[i] = "pending"
  /\ multiPendingRejected' = multiPendingRejected \cup {c}
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, viewVars>>

MultiResumeExpired(c) ==
  /\ multiRequested /\ c \in Approvers /\ multiRunState[c] = "idle"
  /\ \A i \in Interrupts : multiDecision[i] # "pending"
  /\ \E i \in Interrupts : multiDecision[i] \in {"expired", "cancelled"}
  /\ multiResumed' = multiResumed \cup {c}
  /\ multiRunState' = [multiRunState EXCEPT ![c] = "error"]
  /\ multiResults' = [multiResults EXCEPT ![c] = @ \cup {i \in Interrupts : multiDecision[i] = "consumed"}]
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiPartialRejected, multiPendingRejected, viewVars>>

MultiResumeReady(c) ==
  /\ multiRequested /\ c \in Approvers /\ multiRunState[c] = "idle"
  /\ \A i \in Interrupts : multiDecision[i] \in {"approved", "consumed"}
  /\ multiResumed' = multiResumed \cup {c}
  /\ multiRunState' = [multiRunState EXCEPT ![c] = "waiting"]
  /\ multiResults' = [multiResults EXCEPT ![c] = @ \cup {i \in Interrupts : multiDecision[i] = "consumed"}]
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiPartialRejected, multiPendingRejected, viewVars>>

\* The stream reaches an open interrupt. The approver's client gets its details
\* and the run ends on the interrupt; any other client sees the action named
\* and keeps streaming.
MultiDeliver(c) ==
  /\ multiRequested /\ c \in Clients /\ multiRunState[c] = "idle" /\ c \notin multiHeld
  /\ \E i \in Interrupts : multiDecision[i] \in {"pending", "approved"}
  /\ IF c \in Approvers
       THEN /\ multiShown' = [multiShown EXCEPT ![c] = @ \cup {i \in Interrupts : multiDecision[i] \in {"pending", "approved"}}]
            /\ UNCHANGED <<multiHeld, multiRunState, multiResults>>
       ELSE /\ multiHeld' = multiHeld \cup {c}
            /\ multiRunState' = [multiRunState EXCEPT ![c] = "streaming"]
            /\ multiResults' = [multiResults EXCEPT ![c] = @ \cup {i \in Interrupts : multiDecision[i] = "consumed"}]
            /\ UNCHANGED multiShown
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiResumed, multiPartialRejected, multiPendingRejected, multiBystanderRefused>>

\* Another member, or an agent, resumes with the interrupt ids: they are not its
\* own, so the relay answers as for unknown ids and nothing changes.
MultiBystanderResume(c) ==
  /\ multiRequested /\ c \in Bystanders
  /\ multiBystanderRefused' = multiBystanderRefused \cup {c}
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiResumed, multiRunState, multiResults, multiPartialRejected, multiPendingRejected, multiShown, multiHeld>>

\* The other client's run ends on the task's result once no approval is open.
MultiBystanderFinishes(c) ==
  /\ c \in multiHeld /\ multiRunState[c] = "streaming"
  /\ \A i \in Interrupts : multiDecision[i] \in {"consumed", "cancelled", "expired"}
  /\ multiRunState' = [multiRunState EXCEPT ![c] = "done"]
  /\ UNCHANGED <<multiRequested, multiDecision, multiEffects, multiResumed, multiResults, multiPartialRejected, multiPendingRejected, multiShown, multiHeld, multiBystanderRefused>>

MultiNext ==
  \/ MultiRequest
  \/ \E i \in Interrupts : MultiApprove(i) \/ MultiCancel(i) \/ MultiExpire(i) \/ MultiConsume(i)
  \/ \E c \in Clients : MultiPartialResume(c) \/ MultiResumePending(c) \/ MultiResumeExpired(c) \/ MultiResumeReady(c)
      \/ MultiDeliver(c) \/ MultiBystanderResume(c) \/ MultiBystanderFinishes(c)

Next == (OldNext /\ UNCHANGED multiVars) \/ (MultiNext /\ UNCHANGED oldVars)

Spec == Init /\ [][Next]_vars

\* ---- Rules ----
NoEffectWithoutApproval == toolRuns <= consumes
ConsumedAtMostOnce == consumes <= 1
EffectAtMostOnce == toolRuns <= 1
WorkerRetryNotRejected == ~workerRejected
OneTerminalPerRun == \A r \in Runs : terminals[r] <= 1
UncutRunsEndOnce ==
  phase \in {"done", "error"} => \A r \in 1..run : r \in cut \/ terminals[r] = 1
ErrorMeansNoEffect == outcome = "error" => toolRuns = 0
SuccessShowsResult == (outcome = "success" /\ toolRuns > 0) => resultShown
TruncatedNeverSuccess == phase = "truncated" => outcome # "success"
MultiEffectAtMostOnce == \A i \in Interrupts : multiEffects[i] <= 1
MultiNoEffectWithoutApproval == \A i \in Interrupts : multiEffects[i] > 0 => multiDecision[i] = "consumed"
MultiNoResumeWhilePending == \A c \in multiResumed : \A i \in Interrupts : multiDecision[i] # "pending"
MultiConsumedDecisionReplays == \A c \in multiResumed : \A i \in Interrupts : multiDecision[i] = "consumed" => i \in multiResults[c]
MultiCancelPreventsEffect == \A i \in Interrupts : multiDecision[i] = "cancelled" => multiEffects[i] = 0
MultiPartialCoverageRejected == \A c \in multiPartialRejected : multiRunState[c] = "error"
\* Issue 372: interrupt details reach the approver's clients only.
MultiDetailsOnlyToApprover == \A c \in Bystanders : multiShown[c] = {}
\* Another member's run is never held back on someone else's approval.
MultiBystanderNeverHeld == \A c \in Bystanders : multiRunState[c] \in {"idle", "streaming", "done"} /\ c \notin multiPendingRejected
\* Another member cannot resume or cancel an approval that is not theirs.
MultiBystanderCannotResume == multiResumed \subseteq Approvers
\* A finished bystander run shows every action that ran.
MultiBystanderSeesResults == \A c \in multiHeld : multiRunState[c] = "done" => {i \in Interrupts : multiDecision[i] = "consumed"} \subseteq multiResults[c]
====
