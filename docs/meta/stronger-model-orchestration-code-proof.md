# Stronger-model-led orchestration and code-proof evaluation

## Orchestrator prototype

sigil/bridges/v1/stronger-model-leads.mjs exposes three public seams:

- WarmPromptCache keeps a bounded LRU of trusted, model-and-role-specific instructions. Task text, room messages, credentials, and model output never enter the cache.
- buildTailoredHandoff turns one leader assignment into a worker prompt with a named objective, deliverable, parent task, constraints, leader plan, and an explicit untrusted-context boundary.
- createStrongerModelLeadsOrchestrator runs the stronger leader first, validates its bounded plan, checks authorization before the leader call and again before each worker hand-off, and returns worker evidence with cache statistics.

The worker map is intentionally injected. This keeps provider/CLI selection outside the policy boundary and makes the prototype usable with existing Sigil bridges without granting an orchestrator new relay authority.

## Meta code-proof skill evaluation

No code-proof skill is installed in this checkout, and network access is out of scope for this card. The useful evaluation is therefore a contract-level assessment of how such a skill should be applied to Sigil.

### Good fit

A proof-oriented checker is a good fit for small, pure critical functions:

- sigil/relay/v1/invoke-policy.mjs:mayInvoke
  - Missing subject or target always denies.
  - owner permits only the exact owner.
  - members permits any non-empty subject.
  - Unknown policy values deny.
- sigil/connectors/v1/delegation-gate.mjs:operationRequiresStepUp and authorize
  - Unknown operations require step-up.
  - Read operations never accept a step-up as a substitute for a valid token.
  - Mutations require a live, matching, single-use confirmation bound to token, operation, and canonical arguments.
  - Revocation invalidates the grant and all of its confirmations.
- sigil/relay/v1/auth-policy.mjs
  - Issuer allow-lists fail closed.
  - Token, grant, directory, and account-link lifetimes stay within their documented bounds.

These are deterministic policy transitions with small state spaces, so a code-proof skill could generate counterexamples for missing-deny branches and lifetime boundary mistakes.

### Limits

A proof result would not establish that:

- the database transaction and row lock are used at every caller;
- an HTTP route authenticated the request before invoking the pure function;
- a provider or CLI adapter preserved the returned authorization decision;
- prompt injection changed no behavior outside the modeled input;
- cryptographic verification, canonicalization, or PostgreSQL behavior matches an abstract model.

Those claims need the existing route, connector, repository, and integration tests. The proof artifact must therefore be supplemental evidence, never a replacement for the executable boundary tests or signed-envelope verification.

### Recommended adoption gate

For a future installation of Meta's skill, use it first against the three pure seams above with a small invariant file and require:

1. a reproducible proof command and pinned tool version;
2. counterexamples for each intentionally denied branch;
3. a mapping from every proved function to its production callers;
4. the existing focused tests and npm run audit:jcs to remain green;
5. a review when the function signature or policy constants change.

The current prototype does not call or depend on that unavailable skill. It preserves the same fail-closed policy seam by requiring an injected authorize callback before any leader or worker execution.
