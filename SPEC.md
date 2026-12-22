# Synergy — Technical Specification

> **Status:** Draft v1.1 (Phase 1 Decisions Locked)  
> **Project:** Synergy (Multi-Quota AI Orchestrator, Team "Kingdom" Control Plane & Contract-Driven Sync)  
> **Workspace:** `/home/akshay/Desktop/synergy`

---

## 1. Vision & Problem Statement

Modern AI coding workflows are bottlenecked by **three compounding problems**:

1. **Fragmented, Underutilized Capacity (Individual Level):** Developers often have access to unused capacity across separate plans/environments (e.g., personal plan vs. an unused family plan), while a single CLI session (`agy`) binds to one machine-wide credential entry at a time. Naive single-session usage also burns excessive tokens through bloated context windows and oversized model selection.
2. **Uncoordinated Parallelism (Team & Hackathon Level):** During hackathons and fast sprints, teammates either step on each other's files, sit idle ("go stale") while waiting for direction, or let their AI token budgets sit unused.
3. **Painful Integration & Scope Drift (Distributed Level):** Ad-hoc ideas mid-sprint break interfaces and create merge nightmares. Without explicit **contracts**, automated conflict detection, and structured admin triage, parallel speed turns into integration chaos.

**Synergy** solves this in **three progressive phases**, building the execution power and coordination substrate first so a future **Phase 4** can layer on *intellectual stimulation* (an AI acting as a Senior Engineer mentor inside each team).

| Phase | Codename | Scope | Core Outcome |
| :--- | :--- | :--- | :--- |
| **Phase 1** | **The Pool** | Single PC | Isolated worker slots, lightweight quota manager, smart parallel-vs-serial planner, chunked sessions, contract-first execution, automatic failover, minimal token burn. |
| **Phase 2** | **The Kingdom** | Team / Hackathon | Shared control plane where an Admin sets a global Goal, dispatches Tasks + Specs + Contracts to teammates/agents, and prevents idle developers or wasted quotas. |
| **Phase 3** | **The Bridge** | Distributed Sync | Hybrid Git + real-time event sync, contract-gated push/pull integration, Issue-based idea proposals, automated conflict detection, Admin resolution & smart auto-assignment. |
| **Future (Phase 4)** | **The Mentor** | Engineering Mindset | *(Explicitly post-v3)* AI acts as a Senior Engineer teammate—reviewing trade-offs, asking Socratic questions, and keeping humans intellectually engaged. |

---

## 2. Core Design Principles

1. **Contract-First Parallelism:** No two parallel workers write code without a frozen, versioned **Contract** (interfaces, schemas, types, file-ownership globs, invariants, acceptance tests).
2. **Minimal Token Burn by Default:** Prefer fresh session-per-chunk, strict file/context scoping, diff-only handoffs, deterministic tooling (linters/typecheckers/tests) before LLM retries, and the smallest sufficient model + reasoning effort.
3. **Explicit Parallel vs. Serial Decision:** Parallelize *only* when tasks are cleanly decomposable and speed or scale justifies the contract + merge overhead; run serially when coupling is high or task size is small.
4. **Resilient Failover Over Single-Account Fragility:** Treat worker quota slots as interchangeable compute backends. Checkpoints (git branch + diff + contract + concise summary) enable seamless handoff when a slot exhausts its window.
5. **No Stale Humans, No Stale Tokens:** Assignment algorithms consider both developer availability and remaining token capacity so neither people nor budgets idle while others bottleneck.
6. **Human Governance for Scope Changes:** New ideas enter as structured **Issues** with automated conflict analysis—never silent mutations to active contracts or shared code.
7. **Sanctioned Auth & Clear Isolation:** Execution slots must rely on documented authentication paths and real OS/container isolation boundaries (see [Section 8: Security, Isolation & Compliance](#8-security-isolation--compliance)).

---

## 3. High-Level Architecture

```mermaid
flowchart TB
    subgraph P1["Phase 1: The Pool (Single Machine)"]
        REQ["User Task / Prompt"] --> PLAN["Planner & Evaluator"]
        POOL["Lightweight Pool Manager (Quota Tracker)"] <--> PLAN
        PLAN -->|"Parallel + Contract"| C["Contract Store (Versioned)"]
        PLAN -->|"Serial / Chunked"| Q["Task Queue"]
        C --> Q
        Q -->|"Route: Model + Effort + Slot"| W1["Worker Sandbox A (Isolated Auth/Env)"]
        Q -->|"Route: Model + Effort + Slot"| W2["Worker Sandbox B (Isolated Auth/Env)"]
        Q -->|"API / SDK Slot (Optional)"| W3["Worker Slot N (SDK / BYOK)"]
        W1 --> CHK["Checkpoint & Integration Gate"]
        W2 --> CHK
        W3 --> CHK
        CHK -->|"Exhausted: Re-queue Checkpoint"| POOL
    end

    subgraph P2["Phase 2: The Kingdom (Team Control Plane)"]
        ADMIN["Admin / Lead"] --> KUI["Kingdom Interface (Web / TUI)"]
        KUI --> GOAL["Global Goal & Milestone Graph"]
        GOAL --> TASKS["Tasks + Specs + Contracts"]
        TASKS --> TM1["Teammate Node 1 (Local Pool)"]
        TASKS --> TM2["Teammate Node 2 (Local Pool)"]
    end

    subgraph P3["Phase 3: The Bridge (Distributed Sync)"]
        GIT["Git Collaborator Repo (Source of Truth)"]
        RT["Lightweight Realtime Relay (WS / SSE)"]
        IDEA["Teammate Idea -> Issue Proposal"] --> CD["Conflict Detector"]
        CD --> ADMIN
        ADMIN -->|"Approve / Resolve / Reject"| ASSIGN["Manual or Auto Assigner"]
        ASSIGN --> RT
        TM1 <-->|"Push/Pull + Contract Gate"| GIT
        TM2 <-->|"Push/Pull + Contract Gate"| GIT
        TM1 <-->|"Heartbeats / Quota / Events"| RT
        TM2 <-->|"Heartbeats / Quota / Events"| RT
    end

    CHK --> TM1
```

---

## 4. Phase 1 — The Pool (Single-PC Multi-Capacity Orchestrator)

### 4.1 Goals
- Combine multiple available compute/quota slots on one PC without manual babysitting.
- Route each subtask to a slot with available tokens, using the **right model and thinking effort**.
- Run big decomposable tasks in **parallel** (guarded by a Contract) and small/coupled tasks **serially**.
- Split large tasks **chunk-by-chunk across fresh sessions** to avoid context bloat and minimize token burn.
- Survive mid-task quota exhaustion via clean checkpoint handoff.

### 4.2 Constraint Analysis: `agy` Execution & Headless Interface
- The `agy` CLI stores a single machine-wide credential entry on the host, so running two distinct interactive logins concurrently inside one host session is not safe.
- **What `agy` *does* give us natively (verified via `agy --help` & `agy usage --help`):**
  - **Headless execution:** `agy -p "<prompt>" --output-format stream-json --json-schema <schema> --model <tier> --effort <level> --mode auto --sandbox` runs a single fresh chunk without opening an interactive UI and streams structured NDJSON events.
  - **Built-in quota telemetry:** `agy usage --json` reports structured account quota snapshots before and after each chunk—no terminal scraping required.
- **Slot Adapter Architecture (`SlotAdapter`):**
  - Synergy wraps execution behind a pluggable `SlotAdapter` interface (`run(chunk)`, `getQuota()`):
    - **Adapter 1 (Phase 1 v0.1 Default — Local Sequential Fallback):** Drives headless `agy` inside isolated git worktrees sequentially on the current machine, tracking before/after `agy usage --json` deltas and pausing/checkpointing cleanly on exhaustion.
    - **Adapter 2 (Phase 1 v0.2 — Docker / Podman Container):** Each concurrent slot runs in its own isolated container with its own home directory and mounted git worktree.
    - **Adapter 3 (Optional — API / SDK Slot):** Programmatic API/BYOK keys when available for teams.
  - *(OS user profiles were intentionally dropped as unnecessarily awkward compared to containers.)*
  - A `MockSlotAdapter` is also included in v0.1 to deterministically benchmark mid-chunk exhaustion failover without burning real quota.

> [!NOTE]
> Synergy wraps documented headless `agy` interfaces and isolated containers/worktrees rather than reinventing a custom agent loop or patching host credential internals.

### 4.3 Components

1. **Pool Manager (Lightweight Daemon / State File)**
   - Maintains a registry of `WorkerSlot` objects (SQLite or JSON state file with file locking).
   - Tracks per-slot:
     - Remaining capacity estimates (5-hour rolling window, weekly window, or token/cost budget if known).
     - Health status: `HEALTHY | COOLDOWN | EXHAUSTED | OFFLINE | AUTH_REQUIRED`.
     - Reset timestamp (`resets_at`) and supported model tiers.
     - Historical burn rate (tokens/subtask, failure rate).
   - Low overhead: runs as a small local process or CLI wrapper—no heavy LLM calls for bookkeeping.

2. **Planner & Evaluator ("Dispatcher")**
   - Uses a single concise evaluation pass (or deterministic heuristics first, LLM only when ambiguous) to decide:
     - **Topology:** `SERIAL` vs. `PARALLEL` vs. `HYBRID` (DAG with parallel waves).
     - **Chunking:** Breaks large tasks into bounded chunks (target: each chunk fits comfortably in a small fresh session context with clear inputs/outputs and verification command).
     - **Contract Generation:** When topology includes parallel branches, emits a frozen `Contract` *before* dispatching workers.
     - **Model & Effort Routing:** Maps each subtask to the cheapest/fastest model tier and effort level expected to succeed.

3. **Session Runner & Git Worktree Manager**
   - Assigns each parallel subtask its own **git worktree** and branch (`synergy/<task-id>/<chunk-id>`) so workers never collide on disk.
   - Launches each chunk in a **fresh session** seeded *only* with:
     1. The scoped task spec,
     2. The relevant Contract slice,
     3. Minimal file list / interface stubs (never full repo dumps),
     4. Exact verification command (tests/typecheck/lint).
   - Runs verification locally *outside* the LLM loop where possible; feeds only concise failure diffs back on retry.

4. **Checkpoint & Failover Controller**
   - Periodically (and immediately on `RATE_LIMIT` / `QUOTA_EXHAUSTED` / crash), captures:
     - `git diff` / WIP commit on the chunk's worktree branch,
     - Current step state + completed checklist,
     - Last failing test output (truncated),
     - Token consumption so far.
   - Marks the exhausted slot as `COOLDOWN`/`EXHAUSTED` with `resets_at`.
   - Re-assigns the checkpointed chunk to the next highest-scoring available slot with a compact **resume prompt**—never replaying the entire prior conversation history.

### 4.4 Parallel vs. Serial Decision Matrix

| Factor | Choose `SERIAL` (Chunked) | Choose `PARALLEL` (Contracted DAG) |
| :--- | :--- | :--- |
| **File Overlap** | High (same files/core module) | Low (distinct modules/directories) |
| **Interface Stability** | Unclear / exploratory | Clearly definable upfront in a Contract |
| **Task Size** | Small–medium (< ~2 chunks) | Large (≥ 3 independent chunks) |
| **Latency Priority** | Normal | High (speed-critical / hackathon) |
| **Available Healthy Slots** | 1 slot | ≥ 2 slots with headroom |
| **Token Overhead Risk** | Lower (no contract duplication) | Worth it only if chunks save wall-clock time without redundant repo exploration |

### 4.5 Model & Effort Routing Policy

| Subtask Category | Recommended Tier | Effort / Thinking Level | Rationale |
| :--- | :--- | :--- | :--- |
| File search, boilerplate, simple CRUD, docs, unit test stubs | Fast / Light (e.g., Hydrogen-class) | Low | Minimal token cost, high speed |
| Feature implementation within a frozen Contract | Balanced / Executor | Medium | Good accuracy without frontier burn |
| Contract design, architecture, tricky concurrency/security bugs | Flagship / Planner (e.g., Neon/Carbon-class) | High | Prevents expensive rework downstream |
| Failed subtask escalation (after 1–2 failed retries) | Step up one tier | +1 level | Retry smarter instead of looping cheaply |

*Routing score for selecting a `WorkerSlot`:*

```text
score(slot, subtask) =
  w_quota  * normalized_remaining_quota(slot, subtask.model_tier)
+ w_reset  * urgency_use_before_reset(slot)   // prefer quota expiring soonest
+ w_fit    * model_tier_match(slot, subtask)
- w_load   * active_concurrency(slot)
- w_err    * recent_failure_rate(slot)
```

> Using `urgency_use_before_reset` prevents "expiring pool waste"—spending tokens from a slot whose 5-hour/weekly window resets soonest first.

### 4.6 Phase 1 Execution & Failover Flow

```mermaid
sequenceDiagram
    participant U as User
    participant P as Planner / Evaluator
    participant M as Pool Manager
    participant SA as Worker Sandbox A
    participant SB as Worker Sandbox B
    participant G as Git Worktrees & Gate

    U->>P: Submit Big Task
    P->>M: Query Healthy Slots & Quotas
    M-->>P: Slot A (High), Slot B (Medium)
    P->>P: Decide PARALLEL + Generate Contract v1
    P->>G: Create Branch/Worktree per Chunk
    par Chunk 1 (Backend API)
        P->>SA: Fresh Session + Spec + Contract v1
        SA-->>SA: Implements Chunk 1...
        SA-xM: QUOTA_EXHAUSTED mid-chunk
        SA->>G: Save WIP Commit + Compact Summary
        M->>M: Mark Slot A EXHAUSTED (resets_at)
        P->>SB: Resume Chunk 1 from Checkpoint + Contract v1
        SB->>G: Finish + Pass Local Tests
    and Chunk 2 (UI / Client)
        P->>SB: Fresh Session + Spec + Contract v1
        SB->>G: Finish + Pass Local Tests
    end
    G->>G: Validate Against Contract v1 & Merge
    G-->>U: Integrated Result + Token Burn Report
```

### 4.7 Minimal Token Burn Checklist (Phase 1 Invariants)
- [ ] Every chunk runs in a **fresh session** (no endless growing threads).
- [ ] Prompts contain **Contract + owned files + acceptance test**, never whole-repo dumps.
- [ ] Deterministic checks (`lint`, `tsc`, `pytest`) run locally before asking the model to verify.
- [ ] Escalate model/effort *only* on ambiguity or after a bounded retry failure.
- [ ] Handoffs pass **git diff + concise summary** (< ~500 tokens), never raw chat transcripts.
- [ ] Track `tokens_per_merged_chunk` and `rework_rate` to tune chunk sizes and routing weights.

### 4.8 Phase 1 Acceptance Criteria
1. Pool Manager accurately tracks ≥ 2 isolated worker slots and updates health/reset timers.
2. Planner outputs a valid `ExecutionPlan` (`SERIAL` or `PARALLEL`), chunk list, model/effort assignments, and (when parallel) a versioned `Contract`.
3. Two independent chunks run concurrently in separate worktrees and merge cleanly passing contract checks.
4. Simulated exhaustion on Slot A automatically checkpoints WIP state and finishes on Slot B with no lost work and no full-history replay.
5. Token burn report compares estimated tokens saved vs. single monolithic session baseline.

---

### 4.9 Three-Ring File Access & `ScopeFlag` Protocol (No Redundant Re-Implementation)

Every worker operates under **three explicit access rings**:

| Ring | Access | Rule |
| :--- | :--- | :--- |
| **`READ_ONLY`** | Whole repo + frozen contracts from other tasks | Inspect freely for context; **trust** other modules' contracts—never re-implement them. |
| **`WRITE_OWNED`** | Task's `ownership_globs` | Edit freely without asking. |
| **`OUT_OF_SCOPE`** | Everything else | Blocked from silent writes by the post-run `git diff` gate. |

When a worker discovers it needs something outside `WRITE_OWNED`, it emits a structured **`ScopeFlag`** (JSON validated via schema) instead of hacking around it or duplicating another worker's job:

1. **`CLAIM_UNOWNED_FILE`:** Needs to modify a file nobody currently owns.
   - *Unowned:* Auto-expand lease in the local ownership ledger and record it in the run summary.
   - *Owned by another active chunk:* Auto-escalate to `AMENDMENT_REQUEST` to prevent races.
2. **`AMENDMENT_REQUEST`:** Needs a change to a locked contract (`current`, `needed`, `why`, `breaking`).
   - *Non-breaking:* Queued for fast 1-command approval (`synergy flags`), bumps contract minor version (`1.0.0 → 1.1.0`), and notifies the owner.
   - *Breaking:* Pauses affected chunks until resolved by the human/admin.
3. **`MISSING_DEPENDENCY_TASK`:** Discovers functionality **no one is building yet** (e.g., an unbuilt endpoint or helper).
   - Synergy checks the **task & contract registry** to deduplicate against active/queued/completed work.
   - If genuinely unowned, Synergy appends it straight to the shared task queue as `UNASSIGNED` so **any free/idle worker slot** can pick it up with its own worktree and contract.

### 4.10 Phase 1 v0.1 ("Walking Skeleton") Scope
- **Human-in-the-loop by default:** `synergy run` pauses once after generating `ExecutionPlan` + contracts (`contract.json` + `CONTRACT.md`) for approval; `--auto` runs straight through.
- **Manual merge by default:** Passing chunks enter a 1-command merge queue (`synergy merge <chunk>`); `--auto-merge` fast-forwards/rebases passing chunks automatically.
- **Deferred cleanly to v0.2+:** Docker/Podman container adapter, Express + `ws` realtime relay, multi-PC sync, Web UI, optional GitHub adapter, and Phase 4 Mentor.

## 5. Phase 2 — The Kingdom (Team & Hackathon Control Plane)

### 5.1 Concept
In Phase 2, Synergy evolves from one developer's personal pool into **The Kingdom**—a shared hackathon/team workspace where:
- An **Admin** (team lead / architect) sets the overarching **Goal**, milestones, and constraints.
- The Admin (with AI-assisted planning) decomposes the Goal into **Tasks + Specs + Contracts**.
- Each **Teammate** connects their own local Phase 1 node (their PC + their token pool) to the Kingdom and receives clear, scoped, contract-bound missions.
- Everyone sees live progress, blockers, and quota health so **no teammate or token pool sits stale**.

### 5.2 User Roles

| Role | Responsibilities | Permissions |
| :--- | :--- | :--- |
| **Admin (Monarch / Lead)** | Define Goal, approve/version Contracts, assign or auto-assign tasks, triage incoming Issues, resolve conflicts, greenlight releases/demos. | Full write to Goal, Contracts, Task Board, Issue Resolutions, Routing Rules. |
| **Teammate (Knight / Builder)** | Pull assigned Task + Spec + Contract, run local Phase 1 Pool, push verified changes, report blockers, submit new ideas as Issues. | Read Kingdom state, write own assigned branches, update own status/heartbeats, create Issues. |
| **Observer / Judge (Optional)** | Read-only demo/progress view during hackathons. | Read-only dashboard & milestone timeline. |

### 5.3 Core Features

1. **Goal & Decomposition Studio**
   - Admin enters high-level hackathon goal, stack, demo deadline, and hard constraints.
   - AI Planner proposes a **Task DAG** with estimated chunk sizes, model tiers, file-ownership maps, and initial **Contracts**.
   - Admin reviews, tweaks, locks Contracts, and publishes tasks to the Kingdom.

2. **Kingdom Interface (Dual Surface)**
   - **CLI / TUI First (`synergy`):** Primary interface for Phase 1–2 so we ship fast and stay lightweight.
     - `synergy join <kingdom-url>` — fast onboarding for teammates.
     - `synergy next` — pulls next assigned Task + Spec + Contract into a local worktree.
     - `synergy status` — prints personal pool health + current kingdom tasks.
     - `synergy run` — invokes Phase 1 Planner/Workers on the assigned task.
     - `synergy submit` — runs contract gate and submits results.
   - **Web Dashboard (Phase 2b / Secondary once state model settles):**
     - Goal banner & countdown/milestone strip.
     - Task DAG / Kanban board (`BACKLOG → ASSIGNED → IN_PROGRESS → IN_REVIEW → INTEGRATED`).
     - Live teammate strip: active task, heartbeat status, idle/stale alert, *opt-in* abstract quota tier (`HIGH | MED | LOW | EXHAUSTED` — never exposing raw secrets or credentials).
     - Contract Registry with version diffs.

3. **Staleness & Idle Prevention**
   - Configurable stale thresholds:
     - **Idle Teammate:** No active task for > X minutes while backlog has unblocked tasks → highlight to Admin / suggest assignment.
     - **Stale Task:** No heartbeat or commit progress for > Y minutes → ping owner or offer reassignment with checkpoint.
     - **Unused Quota:** Healthy high-quota pool sitting idle while another teammate is blocked/exhausted → recommend offloading an independent chunk (tests, docs, adapter, UI polish).

### 5.4 Hackathon Quick-Start Requirement
- Zero-to-Kingdom setup target: **< 5 minutes** for a 4-person hackathon team using a single deployable binary/docker-compose or CLI + shared Git repo.

### 5.5 Phase 2 Acceptance Criteria
1. Admin can create a Goal, generate/edit a Task DAG with Contracts, and assign tasks to ≥ 3 teammates.
2. Teammate runs `synergy next` and receives the exact scoped Spec, Contract slice, and ready worktree.
3. Dashboard displays live status, contract versions, blockers, and idle/exhausted alerts without leaking credentials.
4. Teammate can hand off a task checkpoint cleanly when switching roles or running out of quota.

---

## 6. Phase 3 — The Bridge (Distributed Sync, Contracts & Issue Governance)

### 6.1 Sync Transport Evaluation

The system needs teammates to **push/pull changes seamlessly** while also handling real-time notifications, heartbeats, and issue/conflict workflows.

| Approach | Strengths | Weaknesses | Verdict |
| :--- | :--- | :--- | :--- |
| **A. Git-Only (Collaborator Repo)** | Battle-tested merges, full audit trail, diffs, offline-safe, free hosting (GitHub/GitLab/Gitea), native PRs & Issues, zero server ops. | Polling lag for live presence, no instant contract-change broadcast or live quota heartbeats. | Strong foundation, slightly sluggish for live hackathon coordination. |
| **B. Custom WebSocket Server** | Instant presence, live DAG updates, immediate conflict/contract alerts. | Re-inventing durable file sync, merge history, conflict markers, offline recovery, and auth is error-prone and expensive to maintain. | Overkill & risky for code storage. |
| **C. Hybrid: Git (Source of Truth) + Lightweight Realtime Relay (Recommended)** | Best of both worlds: Git stores code, contracts, specs, and history safely; a tiny WS/SSE relay handles presence, task assignments, heartbeats, and instant issue/conflict pings. Gracefully degrades to Git-only if the relay drops. | Slightly more moving parts than Git-only (one small stateless/SQLite relay service). | **Optimal choice.** |

> [!TIP]
> **Host-Agnostic Seamless Sync (No Browser PR Ceremony):**
> All core sync uses standard `git` (`worktree`, `branch`, `fetch`, `rebase`, `push`) so it works identically on GitHub, GitLab, Gitea, or a local bare repo. Synergy pushes task branches automatically on checkpoint/completion and pulls updates onto `synergy/main` when notified by the lightweight WS relay (or `git fetch` polling fallback every ~10–15s). Integration is gated locally by contract + ownership + test checks—manual `synergy merge` by default, optional `--auto-merge` for hands-free flow. A **GitHub adapter** is strictly optional if a team wants native PRs/Issues/Actions mirrored.

### 6.2 Seamless Integration via Hybrid Versioned Contracts
Every shared boundary uses a **single-source-of-truth hybrid contract** under `.synergy/contracts/` (or `/contracts/`):
- **`contract.json` (Machine-validated source of truth):** Zod / JSON Schema validated manifest carrying `version`, `ownership_globs`, `read_only_refs`, `depends_on`, `verification_cmd`, and exact interface/type definitions (OpenAPI, JSON Schema, or `.d.ts` where applicable).
- **`CONTRACT.md` (Short human brief):** Concise intent, invariants, and edge cases (~20–40 lines) referencing—never hand-duplicating—the machine schema.

**Automated Integration Gate (runs locally before push AND in CI / Admin node on merge):**
1. **File Ownership Check:** Fails (or warns loudly) if a branch modifies files outside its assigned task's ownership globs without an approved contract amendment.
2. **Schema & Type Validation:** Validates API/data payloads against the locked `Contract` version.
3. **Contract Tests:** Executes consumer/provider mock tests derived from the contract.
4. **Build & Unit Tests:** Standard fast verification suite.
5. **Version Compatibility:**
   - *Patch/Non-breaking* (docs, optional fields): allowed with notice.
   - *Breaking* (removed/renamed fields, changed types/semantics): blocked until **Admin approves a Contract bump** (e.g., `v1 → v2`) and broadcasts migration tasks to affected teammates.

### 6.3 Idea Submission → Conflict Detection → Admin Resolution → Assignment

```mermaid
sequenceDiagram
    participant T as Teammate (Idea Author)
    participant CD as Conflict Detector
    participant A as Admin
    participant AS as Assigner (Manual / Auto)
    participant RT as Realtime Relay + Git
    participant W as Assigned Teammate / Pool

    T->>RT: Submit Idea as Issue (Summary, Impact, Proposed Contract Diff)
    RT->>CD: Trigger Conflict Check
    CD->>CD: Compare vs Active Contracts, Ownership Globs, Open Tasks & Architecture
    CD-->>A: Issue + Conflict Report (Severity, Overlapping Tasks, Suggested Resolutions)
    A->>A: Decide: Approve / Resolve Variant / Defer / Reject
    alt Approved (or Resolved Version)
        A->>RT: Update Contract Version (if needed) + Emit Approved TaskSpec
        A->>AS: Manual Pick OR Auto-Assign
        AS->>AS: Score by Skill Fit, Current Load, Staleness, Quota Headroom
        AS-->>RT: Assign Task to Selected Teammate
        RT->>W: Push Notification + Pullable Branch/Contract
        W-->>RT: Acknowledge & Start Work
    else Deferred / Rejected
        A->>RT: Record Decision & Rationale on Issue
        RT-->>T: Notify Author
    end
```

**Conflict Detector Checks (layered, low token burn):**
1. **Deterministic Layer (0 tokens):** File-path overlap with active `OWNERSHIP.yaml`, AST/symbol intersection, contract schema diff against frozen `contracts/*`.
2. **Semantic Layer (small scoped LLM call, only if deterministic checks are clean or ambiguous):** Checks if the proposed idea contradicts non-functional goals, existing architectural decisions, or another teammate's in-flight task description.
3. **Output:** Structured `ConflictReport` classifying severity (`NONE | LOW_OVERLAP | CONTRACT_BREAKING | GOAL_CONFLICT`) plus 1–3 concrete resolution options for the Admin.

**Auto-Assign Scoring (when Admin chooses "Auto"):**

```text
assign_score(teammate, task) =
  w_skill * domain_tag_match(teammate.skills, task.tags)
+ w_quota * normalized_pool_headroom(teammate)
+ w_idle  * staleness_bonus(teammate.last_active_at)   // boosts idle teammates
+ w_ctx   * contract_locality(teammate.active_contracts, task.contract_refs)
- w_wip   * active_task_count(teammate)
```

### 6.4 Phase 3 Acceptance Criteria
1. Teammates push/pull branches through Git collaborator repo; contract gate blocks unapproved out-of-scope or breaking edits.
2. Realtime relay pushes assignment updates, heartbeats, and contract-bump alerts in < 2 seconds (and system continues working in degraded Git-only mode if relay stops).
3. Teammate submits an idea as an Issue; Conflict Detector flags overlapping file ownership and breaking contract diffs accurately.
4. Admin can approve a modified/resolved version, auto-bump contract version, and either manually assign or auto-assign the resulting task.
5. Auto-assign visibly prioritizes idle teammates with available token headroom while respecting skill/context fit.

---

## 7. Core Data Models (Draft Schemas)

These minimal schemas anchor Phases 1–3 and keep all components interoperable.

### 7.1 `WorkerSlot` (Phase 1)
```json
{
  "slot_id": "sandbox-b",
  "display_name": "Secondary Sandbox",
  "backend_type": "local_agy | docker_container | sdk_api | mock",
  "supported_tiers": ["light", "balanced", "flagship"],
  "status": "HEALTHY",
  "quota_snapshot": {
    "window_5h_remaining_pct": 82,
    "window_weekly_remaining_pct": 64,
    "resets_at": "2026-12-22T20:00:00+05:30",
    "confidence": "agy_usage_json"
  },
  "max_concurrency": 1,
  "active_chunks": 0,
  "recent_failure_rate": 0.05
}
```

### 7.2 `Contract` (Phases 1–3)
```json
{
  "contract_id": "auth-api",
  "version": "1.2.0",
  "status": "LOCKED",
  "owner_task_id": "task-auth-backend",
  "schema_paths": ["contracts/auth-api.openapi.yaml"],
  "ownership_globs": ["src/auth/**", "tests/auth/**"],
  "invariants": [
    "All protected routes return 401 on expired JWT",
    "Token payload includes sub, role, exp"
  ],
  "verification_cmd": "pytest tests/contract/test_auth_contract.py",
  "consumers": ["task-web-login", "task-admin-guard"]
}
```

### 7.3 `TaskSpec` & `ExecutionPlan` (Phases 1–3)
```json
{
  "task_id": "task-web-login",
  "goal_id": "goal-hackathon-mvp",
  "title": "Build login screen & session hook",
  "topology": "PARALLEL",
  "model_tier": "balanced",
  "effort_level": "medium",
  "contract_refs": ["auth-api@1.2.0"],
  "depends_on": [],
  "ownership_globs": ["src/web/auth/**"],
  "acceptance_criteria": [
    "Renders login form with email/password validation",
    "Stores session using auth-api@1.2.0 contract shape"
  ],
  "verification_cmd": "npm test -- --run src/web/auth",
  "assignee": "teammate-2",
  "state": "IN_PROGRESS",
  "checkpoint": {
    "branch": "synergy/task-web-login/chunk-1",
    "last_commit": "a1b2c3d",
    "summary": "Form component complete; session hook tests pending."
  }
}
```

### 7.4 `IssueProposal` & `ConflictReport` (Phase 3)
```json
{
  "issue_id": "issue-014",
  "author": "teammate-3",
  "title": "Add OAuth Google Login button",
  "description": "Judges may prefer 1-click sign-in during demo.",
  "proposed_contract_changes": ["auth-api: add POST /oauth/google"],
  "status": "PENDING_ADMIN",
  "conflict_report": {
    "severity": "CONTRACT_BREAKING",
    "overlapping_paths": ["src/auth/routes.py"],
    "affected_tasks": ["task-auth-backend", "task-web-login"],
    "suggested_resolutions": [
      "Add optional endpoint in auth-api@1.3.0 (backward-compatible) without removing password login",
      "Defer to post-hackathon backlog"
    ]
  },
  "admin_decision": null
}
```

---

## 8. Security, Isolation & Boundaries

1. **Clean Execution Isolation:**
   - Workers execute inside dedicated git worktrees with explicit 3-ring file access (`READ_ONLY`, `WRITE_OWNED`, `OUT_OF_SCOPE`) and optional `agy --sandbox` restrictions.
   - When running multiple concurrent environments later (v0.2+), each Docker/Podman container maintains its own isolated home directory and login session rather than touching the host keyring.
   - Synergy relies on documented CLI/API paths (`agy -p`, `agy usage --json`, or official API keys) and does not tamper with credential stores or bypass auth/rate-limit checks.
2. **Zero Credential Leakage in Kingdom / Relay:**
   - The Kingdom dashboard and realtime relay **never** store, transmit, or display OAuth tokens, API keys, or keyring contents. Only coarse health summaries (`HIGH | MED | LOW | EXHAUSTED`, reset timestamps) are shared—opt-in per teammate.
3. **Branch & Workspace Safety:**
   - Destructive commands (force push, deleting shared branches, silently modifying locked contracts outside `WRITE_OWNED`) are blocked by policy and the post-run `git diff` ownership gate.

---

## 9. Future Direction (Phase 4 — Out of Scope for v1–v3)

> *"Assuming the teammates need to be in an engineering mindset—that's some future problem to solve, so let's just build the power via 3 phases and ultimately make teammates intellectually stimulated… AI needs to act as a senior engineer in their team."*

Once Phases 1–3 deliver reliable capacity, coordination, and contract-driven integration, **Phase 4 ("The Mentor")** will explore:

- **Senior Engineer Mode:** Instead of silently outputting finished code, the agent surfaces trade-offs, asks targeted Socratic questions before critical decisions, and requests brief human rationale on contract changes.
- **Anti-Passivity Review Gates:** Lightweight 2-minute comprehension checks or design-doc diffs before merging major chunks so teammates stay genuinely sharp during and after hackathons.
- **Architectural Memory:** Capturing *why* decisions and conflict resolutions were made (ADR-style logs) so future teammates learn from the Kingdom's engineering history.
- **Deliberate Separation:** Phase 4 is intentionally decoupled from Phases 1–3 so core execution power, token efficiency, and team sync remain rock-solid and fast first.

---

## 10. Repository Structure & Locked Stack

```text
synergy/
├── SPEC.md                     # This specification (v1.1)
├── package.json                # TypeScript ESM package (zod + tsc + node:test)
├── tsconfig.json
├── src/                        # Phase 1 v0.1 "Walking Skeleton"
│   ├── schemas.ts              # Zod schemas & JSON Schema exports
│   ├── store.ts                # File-locked .synergy/state.json persistence
│   ├── contracts.ts            # Hybrid contract.json + CONTRACT.md + 3-ring glob gate
│   ├── slot-manager.ts         # SlotAdapter (LocalAgyAdapter + MockSlotAdapter) + routing
│   ├── worktree.ts             # Host-agnostic Git worktree, diff, checkpoint & merge ops
│   ├── scope-flags.ts          # Claim / Amendment / Missing-Dependency ledger
│   ├── planner.ts              # Headless agy plan generator + human approval flow
│   ├── runner.ts               # Orchestrator, failover controller & usage delta report
│   └── cli.ts                  # `synergy` CLI (init, status, plan, run, merge, flags, demo)
├── tests/                      # Unit + temp-repo integration tests (node:test)
└── examples/
    └── notes-demo/             # 3-module benchmark target (shared, server, client)
```

**Locked Tech Stack:**
- **Language:** TypeScript (Node 22+) everywhere — CLI, orchestrator, future relay, and future UI.
- **Validation:** `zod` (single source of truth → runtime validation + JSON Schema generation).
- **Worker Runtime:** Headless `agy` (`agy -p --output-format stream-json --json-schema ... --sandbox`) + `agy usage --json` telemetry.
- **Future Relay (Phase 2–3):** Express + `ws` (with Git-only graceful fallback).
- **Sync Foundation:** Host-agnostic Git (`worktree` + `synergy/main` + optional GitHub adapter later).

---

## 11. Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| **Token burn increases under parallelism** (duplicate repo exploration, contract overhead) | Defeats core efficiency goal | Enforce strict `SERIAL` threshold for small tasks; pass contract + owned file stubs only; measure `usage` delta per merged chunk. |
| **Inaccurate quota tracking** (rolling windows vs exact token counts) | Unexpected mid-chunk failures | Pair `agy usage --json` before/after snapshots with always-on checkpoint/failover on rate-limit errors. |
| **Contract churn during hackathons** (requirements pivot rapidly) | Gate feels bureaucratic | Fast-path unowned file claims & minor non-breaking amendments; 1-command `synergy flags` approval. |
| **Relay server failure mid-demo** | Team loses coordination | Git-first hybrid architecture: core push/pull/contract validation keeps working without the relay. |

---

## 12. Locked Decisions (v1.1)

1. **Primary Tech Stack:** **TypeScript** (Node 22+, `zod`, future Express + `ws` relay).
2. **Phase 1 Slot Backend:** **Local sequential `agy` adapter** first (plus `MockSlotAdapter` for failover tests); **Docker/Podman container adapter** in v0.2+. OS profiles dropped.
3. **Quota Telemetry Mode:** Native **`agy usage --json`** before/after snapshots + mid-run exhaustion detection.
4. **Phase 2 UI Priority:** **CLI/TUI first**; web dashboard later once state model stabilizes.
5. **Phase 3 Git Host:** **Host-agnostic Git core** with seamless push/pull (`synergy/main`) + optional GitHub adapter.
6. **Worker Runtime:** **Headless `agy`** wrapped per fresh chunk (no reinvented agent loop).
7. **Planner Mode:** **Human-in-the-loop by default**, `--auto` opt-in.
8. **Contract Format:** **Hybrid** — `contract.json` (machine-validated source of truth) + short `CONTRACT.md` (human intent/invariants).
9. **Merge & Scope Policy:** **Manual merge by default** (`--auto-merge` option) + 3-ring `ScopeFlag` protocol (`CLAIM_UNOWNED_FILE`, `AMENDMENT_REQUEST`, `MISSING_DEPENDENCY_TASK` ledger to track work no one is building yet).

---

## 13. Next Steps

1. Run `npm test` and `synergy demo` on the Phase 1 v0.1 walking skeleton to verify failover, 3-ring scope flags, missing-dependency deduplication, and merge queueing.
2. Benchmark on `examples/notes-demo` with real `agy` runs (serial chunked vs. monolithic baseline).
3. Add **v0.2 Docker/Podman container `SlotAdapter`** for concurrent multi-slot execution.
4. Build **Phase 2–3 Express + `ws` relay** and seamless teammate `synergy/main` auto-sync for hackathon day.
