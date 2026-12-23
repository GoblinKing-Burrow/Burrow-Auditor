# Burrow Auditor API

Public project service API. Base mod URL `/api/mods/burrow-auditor/`; ordinary mod scoped `api` helper.

## Settings

`GET /configuration` -> `{ok:true, configuration:{revision,projects:Project[]}, catalog:MinionCatalog, timezone}`.
`GET /configuration?executionHostId=<url-encoded-id>` -> the same envelope, with the requested known host probed in addition to persisted project host IDs. Read-only: no configuration write or revision increment. The Settings host-check flow consumes only `catalog`; it must not replace the unsaved configuration draft with the returned `configuration`. Unknown/unreachable IDs are retained as unavailable host rows with blockers, never silently substituted.
`PUT /configuration` body `{revision,projects}` -> same envelope, revision increments; stale revision409 `configuration_conflict`. Native Settings save/draft behavior; no editing global Minion settings.

Project: `{id,name,description,requirements,repositories:string[],contractSources:string[],targets:string[],targetRoot,executionHostId,runners:Runner[],auditMode:'engineer'|'strict'}`. Omitted auditMode defaults to engineer for new and old stored projects; GET normalizes it without rewriting storage. An existing project PUT that omits auditMode preserves its saved mode, so an older client cannot silently downgrade Strict; an explicit engineer/strict choice changes it. Invalid modes are rejected. IDs stable opaque strings (new UI UUIDs). Text fields default empty; repositories/targets optional (general audit subjects, not code-only). `targetRoot` absolute existing working directory on selected execution host, not a sandbox/repo requirement. `executionHostId` from catalog hosts (`local` means Core host, not automatically source host). At least one runner; one or multiple permitted, including same harness/different models. Project `requirements` are operator-configured baseline; configured source locations are starting points for independent discovery, not allowed-only checklists.
Runner: `{id,name,harness:string,connectionId,model,reasoningEffort:null|string}`. The harness ID must match Core’s minion catalog (including Antigravity when advertised). Only catalog-supported effort values are selectable; null means harness default. Model/effort choices use actual catalog metadata, no guessed universal list. Unavailable stored selections remain visible, not silently replaced.
Catalog: `{harnesses:[{id,name,available,blockers:string[],connections:[{id,name,models:[{id,name,reasoningEfforts:string[]}]}]}],hosts:[{id,name,available,blockers:string[],harnesses:[{id,available,blockers:string[]}]}]}`. `catalog.discovery:{complete:boolean,errors:[{providerId,error}]}` discloses automatic execution-provider enumeration failures without removing hosts from healthy providers. Settings refresh/retry adopts only the new catalog, preserving its unsaved draft and saved revision; failed refresh invalidates stale readiness. Fresh projects choose an automatically discovered host before runner selection, not a typed provider ID. For Node Goblin enumeration the controller mod must be 2026.11.26 or compatible newer (the gateway daemon is unchanged by this discovery correction). Core 2026.11.26.6 is the compatible minimum. Top-level harness availability/blockers are strictly host-independent: enabled policy and eligible connection/model metadata. Local CLI absence must not disable a remote-capable harness globally. Each host's harness rows describe that host's execution prerequisites (matching CLI/capability/transport); `host.available` describes host reachability/eligibility, not universal harness readiness. Runner execution requires the top-level harness/model/effort selection, selected host, and matching selected-host harness row all to be eligible. Missing host-harness readiness is unknown/unavailable, not implicitly ready. Keep unavailable stored selections visible. Catalog readiness is metadata/executable/transport eligibility, not authentication/quota/inference proof. Any protocol capability limitation shown accurately. Model credentials stay in Core connections.

## Audit invocation

`POST /audits` body `{requestId,projectId,subject,objective,references:'',snapshot?:string}` ->202 `{ok:true,audit}`. Existing project auditMode and runner set are frozen at admission; Strict rejects missing/blank snapshot400 `strict_snapshot_required`; snapshot is a general immutable reference whose identity reviewers must verify, not a string that independently establishes proof; caller cannot override/suppress reviewers. Same requestId+exact inputs replays same audit/jobs, conflicting payload409. Run manually from saved selected project in Settings; tools are primary workflow. Independently assess applicable sources and disclose gaps; implementer-provided tests cannot establish requirements. Retain requestId for retry after uncertain submission. Distinct IDs independently admitted concurrently.
`POST /cancel` body `{id}` -> `{ok:true,audit,cancellationRequested}`.

## Archive and tools

`GET /audits?projectId=&date=YYYY-MM-DD&cursor=&limit=` -> `{ok:true,audits:AuditSummary[],hasMore,nextCursor,timezone}`. Date uses operator timezone; empty all. Summary: `{id,projectId,projectName,subject,status,createdAt,updatedAt,runnerCount,completedRunnerCount,error,verdict,snapshot?:string,policy?:Policy}`.
`GET /audit?id=` -> `{ok:true,audit,timezone}`. Reads reconcile durable Core-job receipts and start comparison only after every investigation is terminal. Auditor registers `context.minions.onCompleted` at activation: `{jobId:null}` replays owned in-flight records after activation/replacement, and `{jobId}` reconciles records affected by that owner receipt. There is no standing polling timer. Private operator-chat tool submissions register one caller-bound follow-through and complete it only after the final status, all reports/evidence, and comparison (or terminal blocker) are durably saved. The follow-through ID and result bookkeeping stay out of the public read projection. HTTP manual submissions remain Archive-only. No taskboard or synthetic active-chat dispatch.
Audit: `{id,requestId,projectId,projectName,subject,objective,references,createdAt,updatedAt,status:'preparing'|'running'|'completed'|'partial'|'failed'|'cancelled'|'interrupted',project:Project,requester:{type:'operator'|'agent',agentId?,sessionId?,runId?},runs:AuditRun[],comparison:Comparison,error:null|string,verdictVersion?:1,evidencePolicyVersion?:1|2|3,verdict:null|'pass'|'fail'|'inconclusive'|'split',snapshot?:string,policyVersion?:1,policy?:Policy,decisions?:Decision[],exception?:null|Exception,canRecordException?:boolean}`.
AuditRun: `{id,name,harness,connectionId,model,reasoningEffort,jobId:null|string,status:'preparing'|'queued'|'running'|'succeeded'|'failed'|'interrupted'|'cancelled',report:null|string,evidence:array,blockers:string[],warnings:string[],error:null|string,createdAt,updatedAt,verdict:null|'pass'|'fail'|'inconclusive',verdictReason?:string}`. Report retained exactly as returned; execution succeeded is not audit pass. Errors, partial reports, missing evidence stay visible.
Comparison: `{status:'pending'|'running'|'completed'|'failed'|'unavailable'|'not_applicable',report:null|string,error:null|string,jobId:null|string,runnerId:null|string,verdictInputsOutdated?:true}`. For one runner not_applicable. For multiple original reports, after all investigations terminal, separate derived comparison run uses first successful configured runner and all original reports. Identifies agreements, disagreements, unique findings and limitations; the comparison can neither rewrite a report nor determine a verdict. If too few returned reports or comparison fails, explicitly unavailable/failed, originals accessible. No cross-investigation report injection before terminal barrier; no claim of OS sandbox secrecy in a shared filesystem.


Audits with `verdictVersion:1` capture explicit standalone `Verdict: PASS`, `Verdict: FAIL`, or `Verdict: INCONCLUSIVE` declarations from a successful job’s original report. A preamble is allowed; whole-line Markdown bold is accepted. Repeated identical declarations are allowed; conflicting declarations are inconclusive. Quoted and code examples do not count, and a declaration alone is not a report. Auditor does not interpret prose or use the comparison to infer a verdict. Active retry prompt bytes do not change on upgrade. Original reports, saved comparisons, and delivered notifications are not rewritten or replayed by corrected capture. `comparison.verdictInputsOutdated` flags a saved comparison whose verdict metadata predates and differs from the correction.

A pre-verdict or nonterminal runner has `verdict:null`. Non-successful jobs are marked inconclusive with `runner_did_not_complete`; missing or invalid declarations yield `runner_verdict_missing_or_invalid`. Those synthesized values have a `verdictReason`. Scope governs the verdict: for example, no live verification is required by a source-only objective.

The overall verdict is derived after all investigations reach terminal status, not from execution success or the comparison: any pass plus any fail is `split`; a fail without a pass is `fail`; unanimous pass is `pass`; otherwise `inconclusive`. Pending or historical audits are not assigned a verdict. With multiple runners, comparison status still indicates whether analysis of the original reports is pending or unavailable; the overall verdict does not imply a comparison succeeded.

Registered mod-authorized tools (no per-agent MCP grant): `auditor_projects` (list configured project summaries and configured runner eligibility), `auditor_submit` (same body as POST audits), `auditor_read` ({id}), `auditor_list` ({projectId?,date?,cursor?,limit?}), `auditor_cancel` ({id}), `auditor_decide` ({id,requestId,action,rationale}). Core trusted caller metadata determines audit ownership and is never taken from input. Agents can submit only to operator-configured projects and list, read or cancel only their own agent-submitted audits; other records are not exposed, even by ID. All original reports preserved directly in Archive independent of implementing agent. HTTP routes retain existing operator auth/same-origin JSON behavior; tools do not gain operator access; the Archive retains the operator-wide view. No main-screen control contribution.

Legacy pre-redesign audits are preserved read-only in Archive as legacy records with their original report and execution/history limitations; no need to select an old agent to create new audits. Legacy config is not silently transformed into a default project.

Auditor supplies independent findings and a project-specific policy disposition. Neither passive `waitReceiptId` nor `wake:true` selects the policy or requires an audit for every task. Project Engineer/Strict mode and operator requirements govern the engineer’s next action; they do not restrict Core tools or create a global publication gate.


## Project policy and decisions

`Policy = {mode:'engineer'|'strict',state:'advisory'|'pending'|'blocked'|'passed'|'exception',mayProceed:boolean,reason:string}`. New audits freeze policyVersion1 and their saved Project at admission. Engineer always returns advisory/mayProceed:true, with a rationale-recording requirement; this is discretion, not a verdict rewrite. Strict is pending/mayProceed:false until all investigations and any comparison are terminal. A final unanimous original PASS plus the submitted nonblank snapshot returns passed/true. Other verdicts and unsuccessful inspections return blocked/false. Derived comparison failures do not rewrite original verdicts. An exact recorded exception returns exception/true. No state authorizes uninspected or later changes. Older audits without policyVersion retain no policy and are not retroactively gated.

`auditor_decide` tool body `{id,requestId,action:'correct'|'reaudit'|'proceed',rationale}` returns `{ok:true,audit}`. Caller ownership is enforced like read/cancel; no input actor identity accepted. Only final policy-versioned audits accept decisions; blank rationale/unknown keys400 `invalid_decision_request`; pending409 `audit_not_terminal`; blocked Strict proceed409 `strict_audit_blocked`. `Decision = {requestId,action,rationale,requester:{type:'agent',agentId,sessionId?,runId?}|{type:'operator'},agentId?:string,createdAt,snapshot?:string}`. The redundant agentId is retained for existing agent-row readers; operator records never fabricate an agent identity. Decisions are append-only; identical caller-bound request ID/input replays without an extra record; changed input409 `audit_decision_conflict`. Rationale records do not relabel or repair findings. Later snapshots require a new audit/request ID, not reuse of a prior passing audit.

Operator HTTP `POST /exception` body `{id,reason}` returns200 `{ok:true,audit}`. Existing interactive-auth/same-origin JSON rules apply. No ordinary exception tool is registered. Only blocked final Strict policy-versioned audits with snapshot accept it; pending409 `audit_not_terminal`; Engineer/PASS409 `audit_exception_not_applicable`; historical409 `historical_audit_read_only`; blank reason/unknown keys400 `invalid_exception_request`. `Exception = {auditId,snapshot,reason,createdAt,requester:{type:'operator'},verdict}`; the verdict/reports remain unchanged. Exact repeated reason replays the existing record without changing timestamps; different reason409 `audit_exception_conflict`. HTTP detail exposes `canRecordException:true` only when applicable and `canRecordDecision:true` for policy-versioned final audits; ordinary agent reads always false for both UI actions. This is a UI capability hint, not an extra authority claim. Existing trusted admin HTTP/Backdoor access remains trusted—no new Core provenance or agent containment boundary.

New follow-through terminal payloads include `policy` and supplied `snapshot` alongside audit locator/status/verdict/comparison fields. Before freezing a new payload, Auditor measures its serialized JSON in UTF-8 bytes: above 64,000 bytes it uses only `{auditId,readTool,status,verdict}`. Exactly 64,000 bytes keeps the full notification. Authorized detail reads retain the complete snapshot, policy and original reports. Frozen historical payloads are never replaced, including when prior acceptance is uncertain; pending delivery retries the exact frozen result. A delivery failure leaves `notificationStatus: "pending"` in authorized detail/list responses and a pending notice in Archive, without blocking detail reads or startup reconciliation. Successful delivery changes this status to `"completed"`. These retries do not rerun investigations or comparisons. Operator exceptions and engineer decisions are read in Archive/ordinary reads, not unsolicited second wakes. Mode changes apply only to future admissions and cannot change an existing audit by idempotent replay. A retry must retain the exact snapshot field, including its presence; omission or change409 `audit_request_conflict`.

Operator HTTP `POST /decision` has the same `{id,requestId,action,rationale}` payload and action/terminal/idempotency rules as `auditor_decide`, but uses existing operator authorization, can access manual as well as agent-owned audits, and records `requester:{type:'operator'}`. This completes the manual Engineer rationale workflow; ordinary agent tools remain owner-scoped. Operator and agent decision keys are separated. Blocked Strict still rejects proceed; Record exception remains a distinct explicit operator action.

### Contract evidence

Policy version 3 uses project requirements, applicable contracts, submitted scope and technical evidence. Auditor never requests a private thread or forwards one to reviewers. Missing conversation history does not affect verdicts. Requester identity remains for access control, deduplication and delivery, not review. Unconfirmed earlier submissions without a job ID are interrupted rather than replayed under changed instructions.


Archive continuation cursors now emit v2 with a fixed-size SHA-256 context binding over
`JSON.stringify([projectId,date,timezone,agentId])` (operator scope uses `null`). JSON
serialization preserves lone-surrogate identity. Valid v1 cursors remain accepted under
the existing 4096-character input guard. Filters, operator timezone and caller scope
must match exactly on replay, including after a fresh Mod activation. This binding is
not authentication or a signature: trusted route/tool authorization and ownership
checks remain authoritative.

### Archive work and consistency

The per-activation routing index keeps only key, ID, creation time, owner and
project, not reports, summaries or settings values. Auditor never changes these
routing fields. Existing startup reconciliation seeds current records without
extra reads. Successful saves update the index. Detail still reads the original;
list reads each selected original and rechecks visibility, filters and order.
No durable index, background scan, record cap or write-on-read.

* A healthy indexed page reads at most `limit` whole records, eight in flight
  per request. Up to eight more candidates may be inspected for unavailable
  or changed rows. Separately, four batches (32 originals) per request repair
  missing routes, prioritizing unseen keys then rotating failed reads. This
  bounds full-value reads, **not bytes**, uptime memory or total CPU.
* Follow `nextCursor` while `hasMore`, even on empty pages. Large cold legacy
  sets can return `indexing:true` until all names have been attempted. Repair
  cursors keep the same chronological boundary (null before the first result);
  the step nonce distinguishes successive pages, not a snapshot or authority.
  Restart rebuilds hints and may repeat indexing, not audit execution by list.
* `inventoryIncomplete` means known gaps, not a global health check. Accumulate
  warnings across pages. Missing/failed reads are retried; restart the listing
  from page one after repair to see records above the boundary. Enumeration
  errors and invalid identity/timestamps still fail closed. No cursor advances
  using a failed or unauthorized record.
* This is a live traversal, not a snapshot. Each page enumerates keys afresh;
  inserts before the cursor require refresh, later ones may appear. Removed
  keys drop out; reads racing deletion can show the pre-delete observation
  or a gap. Updates are as of individual reads, not one shared instant.
  Out-of-band changes to immutable routing fields or reuse of a deleted ID
  without an observed absence are unsupported; restart after offline repairs.
  A stale hint cannot authorize returning an original.

Core settings listKeys orders **names only** (100 per call), not creation time,
with no change feed or atomic secondary index. To detect missed writes/removals
without sacrificing chronological order we retain O(N) name enumeration and
routing memory and O(M log M) sorting for M matches. Startup still reconciles
all current records. Avoiding those costs would require a different storage
contract; paging hash keys alone would silently change ordering and filters.

### Recorded Archive references

`contributions.references: ["audit"]` declares `[mod:burrow-auditor:audit:<encodedId>]` as an Archive locator. `reference_read` only validates the enabled locator type. It does not dispatch a tool, verify access or establish that an audit exists.

For an explicit reference read, use `auditor_read({id, recorded: true})` with the decoded ID under the normal agent ownership check. The operator Archive opens and refreshes `GET /audit?id=<encodedId>&recorded=1`. Both return saved details (including snapshot, originals and comparison when available) without reconciling jobs or starting a pending comparison. Missing and unauthorized records do not produce a preview. Omitting the flag retains the ordinary reconciliation behavior.
