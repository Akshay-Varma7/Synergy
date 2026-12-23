import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { bumpSemver, globToRegExp, normalizePath, writeHybridContract } from "./contracts.js";
import {
  SEMANTIC_CONFLICT_JSON_SCHEMA,
  type ChunkTask,
  type ConflictReport,
  type ConflictSeverity,
  type ContractManifest,
  type IssueProposal,
  type KingdomState,
  type OwnershipLease,
  type QuotaSnapshot,
  type QuotaTier,
  type TeammatePresence,
} from "./schemas.js";

/**
 * Convert a private QuotaSnapshot into a coarse, shareable QuotaTier.
 * Ensures the Kingdom relay/dashboard NEVER leaks credentials or exact raw billing telemetry.
 */
export function toQuotaTier(snapshot: QuotaSnapshot | null | undefined): QuotaTier {
  if (!snapshot) return "UNKNOWN";
  const pct = snapshot.window5hRemainingPct;
  if (pct === null || pct === undefined) return "UNKNOWN";
  if (pct <= 2) return "EXHAUSTED";
  if (pct < 25) return "LOW";
  if (pct < 60) return "MED";
  return "HIGH";
}

function quotaTierScore(tier: QuotaTier): number {
  switch (tier) {
    case "HIGH":
      return 1.0;
    case "MED":
      return 0.65;
    case "LOW":
      return 0.25;
    case "EXHAUSTED":
      return 0.0;
    default:
      return 0.5;
  }
}

function globsPotentiallyOverlap(a: string, b: string): boolean {
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (na === nb) return true;

  // Test concrete representative sample paths against each regex.
  const sampleFrom = (g: string): string =>
    normalizePath(g)
      .replace(/\*\*\//g, "a/")
      .replace(/\*\*/g, "a/b")
      .replace(/\*/g, "file")
      .replace(/\?/g, "x");

  const regA = globToRegExp(na);
  const regB = globToRegExp(nb);
  if (regA.test(nb) || regB.test(na)) return true;
  if (regA.test(sampleFrom(nb)) || regB.test(sampleFrom(na))) return true;

  const prefixA = na.split(/[*?]/)[0].replace(/\/$/, "");
  const prefixB = nb.split(/[*?]/)[0].replace(/\/$/, "");
  if (prefixA && prefixB && (prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA))) {
    return true;
  }
  return false;
}

export interface IssueDraft {
  author: string;
  title: string;
  description: string;
  targetPaths?: string[];
  contractId?: string;
  proposedContractChanges?: string[];
  breaking?: boolean;
  tags?: string[];
  verificationCmd?: string;
}

/**
 * Deterministic 0-token Conflict Detector (Phase 3 Layer 1).
 * Compares an incoming IssueProposal against active contracts, ownership leases, and tasks.
 */
export function detectIssueConflicts(
  context: {
    contracts: Record<string, ContractManifest>;
    ownershipLedger: OwnershipLease[];
    tasks: Record<string, ChunkTask>;
  },
  draft: IssueDraft
): ConflictReport {
  const targetPaths = (draft.targetPaths ?? []).map(normalizePath).filter(Boolean);
  const overlappingPaths = new Set<string>();
  const affectedTasks = new Set<string>();
  const affectedContracts = new Set<string>();

  for (const path of targetPaths) {
    for (const lease of context.ownershipLedger) {
      if (globsPotentiallyOverlap(path, lease.glob)) {
        overlappingPaths.add(path);
        affectedTasks.add(lease.taskId);
      }
    }
    for (const task of Object.values(context.tasks)) {
      if (task.state === "MERGED") continue;
      if (task.ownershipGlobs.some((g) => globsPotentiallyOverlap(path, g))) {
        overlappingPaths.add(path);
        affectedTasks.add(task.taskId);
      }
    }
    for (const contract of Object.values(context.contracts)) {
      if (contract.ownershipGlobs.some((g) => globsPotentiallyOverlap(path, g))) {
        affectedContracts.add(contract.contractId);
        for (const consumer of contract.consumers) affectedTasks.add(consumer);
      }
    }
  }

  if (draft.contractId && context.contracts[draft.contractId]) {
    const contract = context.contracts[draft.contractId];
    affectedContracts.add(contract.contractId);
    affectedTasks.add(contract.ownerTaskId);
    for (const consumer of contract.consumers) affectedTasks.add(consumer);
  }

  const hasContractChange =
    Boolean(draft.contractId && context.contracts[draft.contractId]) &&
    ((draft.proposedContractChanges?.length ?? 0) > 0 || Boolean(draft.breaking));

  const suggestedResolutions: string[] = [];
  let severity: ConflictReport["severity"] = "NONE";
  let summary = "No file ownership or contract conflicts detected.";

  if (draft.breaking && hasContractChange) {
    severity = "CONTRACT_BREAKING";
    const contract = draft.contractId ? context.contracts[draft.contractId] : undefined;
    const nextMinor = contract ? bumpSemver(contract.version, false) : "next minor";
    const nextMajor = contract ? bumpSemver(contract.version, true) : "next major";
    summary = `Breaking change proposed against locked contract ${draft.contractId}.`;
    suggestedResolutions.push(
      `Make change backward-compatible as ${draft.contractId}@${nextMinor} (optional field/endpoint).`,
      `Approve breaking bump to ${draft.contractId}@${nextMajor} and notify affected tasks: ${Array.from(affectedTasks).join(", ") || "none"}.`,
      "Defer proposal until current sprint milestone merges."
    );
  } else if (overlappingPaths.size > 0 || hasContractChange) {
    severity = "LOW_OVERLAP";
    summary = `Overlaps with ${overlappingPaths.size} active path(s) / ${affectedContracts.size} contract(s).`;
    if (overlappingPaths.size > 0) {
      suggestedResolutions.push(
        "Wait for overlapping task(s) to merge or split into a disjoint sub-directory."
      );
    }
    if (hasContractChange && draft.contractId) {
      const nextMinor = bumpSemver(context.contracts[draft.contractId].version, false);
      suggestedResolutions.push(
        `Approve non-breaking minor contract bump to ${draft.contractId}@${nextMinor}.`
      );
    }
  } else {
    suggestedResolutions.push("Safe to approve and auto-assign immediately.");
  }

  return {
    severity,
    overlappingPaths: Array.from(overlappingPaths).sort(),
    affectedTasks: Array.from(affectedTasks).sort(),
    affectedContracts: Array.from(affectedContracts).sort(),
    suggestedResolutions,
    summary,
  };
}

const SEVERITY_RANK: Record<ConflictSeverity, number> = {
  NONE: 0,
  LOW_OVERLAP: 1,
  GOAL_CONFLICT: 2,
  CONTRACT_BREAKING: 3,
};

export interface SemanticConflictResult {
  hasConflict: boolean;
  severity: ConflictSeverity;
  summary: string;
  affectedTasks: string[];
  suggestedResolutions: string[];
}

export type SemanticConflictChecker = (
  state: Pick<KingdomState, "goal" | "contracts" | "tasks">,
  draft: IssueDraft,
  deterministic: ConflictReport
) => Promise<SemanticConflictResult | null>;

/** Merge Layer 1 (deterministic) and Layer 2 (semantic LLM) reports without ever downgrading severity. */
export function mergeConflictReports(
  base: ConflictReport,
  semantic: SemanticConflictResult | null
): ConflictReport {
  if (!semantic || (!semantic.hasConflict && semantic.severity === "NONE")) {
    return base;
  }
  const severity =
    SEVERITY_RANK[semantic.severity] > SEVERITY_RANK[base.severity]
      ? semantic.severity
      : base.severity;
  const affectedTasks = Array.from(new Set([...base.affectedTasks, ...semantic.affectedTasks])).sort();
  const baseSuggestions =
    base.severity === "NONE" ? [] : base.suggestedResolutions;
  const suggestedResolutions = Array.from(
    new Set([...baseSuggestions, ...semantic.suggestedResolutions])
  ).slice(0, 5);
  const summary =
    base.severity === "NONE"
      ? semantic.summary
      : `${base.summary} Semantic check: ${semantic.summary}`;

  return {
    ...base,
    severity,
    affectedTasks,
    suggestedResolutions:
      suggestedResolutions.length > 0 ? suggestedResolutions : base.suggestedResolutions,
    summary,
  };
}

function buildSemanticConflictPrompt(
  state: Pick<KingdomState, "goal" | "contracts" | "tasks">,
  draft: IssueDraft,
  deterministic: ConflictReport
): string {
  const contracts = Object.values(state.contracts).map(
    (c) => `- ${c.contractId}@${c.version}: ${c.title} | invariants: ${c.invariants.join("; ") || "none"}`
  );
  const tasks = Object.values(state.tasks)
    .filter((t) => t.state !== "MERGED")
    .slice(0, 25)
    .map((t) => `- ${t.taskId} [${t.state}]: ${t.title} (owns: ${t.ownershipGlobs.join(", ")})`);

  return [
    "You are the Synergy Phase 3 Layer 2 Semantic Conflict Detector.",
    "Check whether the incoming issue proposal contradicts the Kingdom goal, locked contract invariants, or active tasks.",
    "Keep output concise and actionable. Return hasConflict=false and severity='NONE' if cleanly compatible.",
    "",
    `Kingdom goal: ${state.goal}`,
    `Deterministic Layer 1 finding: ${deterministic.severity} — ${deterministic.summary}`,
    "",
    "Locked contracts:",
    ...(contracts.length > 0 ? contracts : ["- (none)"]),
    "",
    "Active tasks:",
    ...(tasks.length > 0 ? tasks : ["- (none)"]),
    "",
    "Incoming Issue Proposal:",
    `- Title: ${draft.title}`,
    `- Description: ${draft.description}`,
    `- Target paths: ${(draft.targetPaths ?? []).join(", ") || "none"}`,
    `- Proposed contract changes: ${(draft.proposedContractChanges ?? []).join("; ") || "none"}`,
  ].join("\n");
}

function parseSemanticEnvelope(rawStdout: string): SemanticConflictResult | null {
  try {
    const envelope = JSON.parse(rawStdout) as Record<string, unknown>;
    const parseJsonStr = (s: string): Record<string, unknown> => {
      const cleaned = s.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      return JSON.parse(cleaned) as Record<string, unknown>;
    };
    let payload: Record<string, unknown> | null = null;
    if (envelope.structured_output && typeof envelope.structured_output === "object") {
      payload = envelope.structured_output as Record<string, unknown>;
    } else if (envelope.result && typeof envelope.result === "object") {
      const r = envelope.result as Record<string, unknown>;
      payload =
        r.structured_output && typeof r.structured_output === "object"
          ? (r.structured_output as Record<string, unknown>)
          : r;
    } else if (typeof envelope.response === "string") {
      payload = parseJsonStr(envelope.response);
    } else if (typeof envelope.hasConflict === "boolean") {
      payload = envelope;
    }
    if (!payload) return null;
    const validSeverities = new Set<ConflictSeverity>([
      "NONE",
      "LOW_OVERLAP",
      "GOAL_CONFLICT",
      "CONTRACT_BREAKING",
    ]);
    const sev = String(payload.severity ?? "NONE") as ConflictSeverity;
    return {
      hasConflict: Boolean(payload.hasConflict),
      severity: validSeverities.has(sev) ? sev : "NONE",
      summary: String(payload.summary ?? "").trim() || "Semantic check completed.",
      affectedTasks: Array.isArray(payload.affectedTasks) ? payload.affectedTasks.map(String) : [],
      suggestedResolutions: Array.isArray(payload.suggestedResolutions)
        ? payload.suggestedResolutions.map(String)
        : [],
    };
  } catch {
    return null;
  }
}

/**
 * Default Phase 3 Layer 2 Semantic Conflict Checker powered by a small scoped headless `agy` call.
 * Fails open (returns null) if `agy` is unavailable or times out so issue creation never stalls.
 */
export function runAgySemanticConflictCheck(
  state: Pick<KingdomState, "goal" | "contracts" | "tasks">,
  draft: IssueDraft,
  deterministic: ConflictReport,
  timeoutMs = 30_000
): Promise<SemanticConflictResult | null> {
  const prompt = buildSemanticConflictPrompt(state, draft, deterministic);
  return new Promise((resolve) => {
    const child = spawn(
      "agy",
      [
        "-p",
        prompt,
        "--output-format",
        "json",
        "--json-schema",
        JSON.stringify(SEMANTIC_CONFLICT_JSON_SCHEMA),
        "--effort",
        "low",
        "--mode",
        "plan",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        resolve(null);
        return;
      }
      resolve(parseSemanticEnvelope(stdout));
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

export function createIssueProposal(
  state: KingdomState,
  draft: IssueDraft,
  now = new Date().toISOString()
): IssueProposal {
  const conflictReport = detectIssueConflicts(state, draft);
  const issue: IssueProposal = {
    issueId: `issue-${randomUUID().slice(0, 6)}`,
    author: draft.author,
    title: draft.title,
    description: draft.description,
    targetPaths: draft.targetPaths ?? [],
    contractId: draft.contractId,
    proposedContractChanges: draft.proposedContractChanges ?? [],
    breaking: Boolean(draft.breaking),
    tags: draft.tags ?? [],
    verificationCmd: draft.verificationCmd ?? "npm test",
    status: "PENDING_ADMIN",
    conflictReport,
    adminDecision: null,
    resolutionNote: null,
    spawnedTaskId: null,
    assignedTo: null,
    createdAt: now,
    updatedAt: now,
  };
  state.issues.push(issue);
  state.updatedAt = now;
  return issue;
}

/**
 * Create an issue with layered conflict detection:
 * Layer 1 (deterministic, 0 tokens) always runs; Layer 2 (semantic) runs only when enabled
 * and Layer 1 did not already classify a hard CONTRACT_BREAKING conflict (unless forceSemantic=true).
 */
export async function createIssueProposalAsync(
  state: KingdomState,
  draft: IssueDraft,
  opts: {
    semanticChecker?: SemanticConflictChecker;
    forceSemantic?: boolean;
    now?: string;
  } = {}
): Promise<IssueProposal> {
  const now = opts.now ?? new Date().toISOString();
  const baseReport = detectIssueConflicts(state, draft);
  let finalReport = baseReport;

  if (
    opts.semanticChecker &&
    (opts.forceSemantic || baseReport.severity !== "CONTRACT_BREAKING")
  ) {
    const semantic = await opts.semanticChecker(state, draft, baseReport);
    finalReport = mergeConflictReports(baseReport, semantic);
  }

  const issue: IssueProposal = {
    issueId: `issue-${randomUUID().slice(0, 6)}`,
    author: draft.author,
    title: draft.title,
    description: draft.description,
    targetPaths: draft.targetPaths ?? [],
    contractId: draft.contractId,
    proposedContractChanges: draft.proposedContractChanges ?? [],
    breaking: Boolean(draft.breaking),
    tags: draft.tags ?? [],
    verificationCmd: draft.verificationCmd ?? "npm test",
    status: "PENDING_ADMIN",
    conflictReport: finalReport,
    adminDecision: null,
    resolutionNote: null,
    spawnedTaskId: null,
    assignedTo: null,
    createdAt: now,
    updatedAt: now,
  };
  state.issues.push(issue);
  state.updatedAt = now;
  return issue;
}

/**
 * Phase 3 Auto-Assign Scoring (SPEC Section 6.3):
 * Balances skill fit, quota headroom, idle staleness bonus, contract locality, and active WIP.
 */
export function scoreTeammateForTask(
  teammate: TeammatePresence,
  task: Pick<ChunkTask, "tags" | "contractRefs">,
  nowMs = Date.now()
): number {
  const taskTags = new Set(task.tags.map((t) => t.toLowerCase()));
  const skillMatches = teammate.skills.filter((s) => taskTags.has(s.toLowerCase())).length;
  const skillFit = taskTags.size > 0 ? skillMatches / taskTags.size : 0.5;

  const quotaHeadroom = quotaTierScore(teammate.quotaTier);

  const lastActiveMs = Date.parse(teammate.lastActiveAt);
  const idleMinutes = Number.isFinite(lastActiveMs) ? Math.max(0, (nowMs - lastActiveMs) / 60_000) : 0;
  const stalenessBonus = Math.min(1, idleMinutes / 30);

  const taskContractIds = new Set(task.contractRefs.map((r) => r.split("@")[0]));
  const localityHits = teammate.activeContracts.filter((c) => taskContractIds.has(c)).length;
  const contractLocality = taskContractIds.size > 0 ? localityHits / taskContractIds.size : 0;

  const wipPenalty = teammate.activeTaskIds.length;

  return (
    2.5 * skillFit +
    2.0 * quotaHeadroom +
    1.8 * stalenessBonus +
    1.0 * contractLocality -
    1.5 * wipPenalty
  );
}

export function autoAssignTeammate(
  teammates: TeammatePresence[],
  task: Pick<ChunkTask, "tags" | "contractRefs">,
  nowMs = Date.now()
): TeammatePresence | null {
  let best: TeammatePresence | null = null;
  let bestScore = -Infinity;
  for (const tm of teammates) {
    if (tm.quotaTier === "EXHAUSTED") continue;
    const score = scoreTeammateForTask(tm, task, nowMs);
    if (score > bestScore) {
      bestScore = score;
      best = tm;
    }
  }
  return best;
}

export interface ResolveIssueOptions {
  decision: "APPROVE" | "DEFER" | "REJECT";
  resolutionNote?: string;
  assignTo?: string;
  autoAssign?: boolean;
  repoRoot?: string;
}

export function resolveIssue(
  state: KingdomState,
  issueId: string,
  opts: ResolveIssueOptions,
  now = new Date().toISOString()
): {
  ok: boolean;
  message: string;
  issue?: IssueProposal;
  spawnedTask?: ChunkTask;
  bumpedContract?: { contractId: string; version: string };
} {
  const issue = state.issues.find((i) => i.issueId === issueId);
  if (!issue) {
    return { ok: false, message: `Issue '${issueId}' not found.` };
  }
  if (issue.status !== "PENDING_ADMIN") {
    return { ok: false, message: `Issue '${issueId}' already resolved (${issue.status}).` };
  }

  issue.adminDecision = opts.decision;
  issue.resolutionNote = opts.resolutionNote ?? null;
  issue.updatedAt = now;

  if (opts.decision === "REJECT") {
    issue.status = "REJECTED";
    state.updatedAt = now;
    return { ok: true, message: `Rejected ${issueId}.`, issue };
  }

  if (opts.decision === "DEFER") {
    issue.status = "DEFERRED";
    state.updatedAt = now;
    return { ok: true, message: `Deferred ${issueId}.`, issue };
  }

  issue.status = "APPROVED";
  let bumpedContract: { contractId: string; version: string } | undefined;

  if (issue.contractId && state.contracts[issue.contractId]) {
    const contract = state.contracts[issue.contractId];
    if (issue.proposedContractChanges.length > 0 || issue.breaking) {
      const newVersion = bumpSemver(contract.version, issue.breaking);
      contract.version = newVersion;
      contract.status = "LOCKED";
      for (const ch of issue.proposedContractChanges) {
        contract.interfaceSummary.push(`[v${newVersion}] ${ch}`);
      }
      if (opts.repoRoot) {
        writeHybridContract(opts.repoRoot, contract);
      }
      bumpedContract = { contractId: contract.contractId, version: newVersion };
    }
  }

  const taskId = `task-${issue.issueId}`;
  const contractRefs =
    issue.contractId && state.contracts[issue.contractId]
      ? [`${issue.contractId}@${state.contracts[issue.contractId].version}`]
      : [];

  const spawnedTask: ChunkTask = {
    taskId,
    goalId: "kingdom-goal",
    title: issue.title,
    description: `${issue.description}\n\n(Approved from ${issue.issueId} by admin.)`,
    source: "issue_proposal",
    modelTier: "balanced",
    effortLevel: "medium",
    contractRefs,
    tags: issue.tags,
    dependsOn: [],
    ownershipGlobs: issue.targetPaths.length > 0 ? issue.targetPaths : [`src/${issue.issueId}/**`],
    readOnlyPaths: ["."],
    acceptanceCriteria: [`Satisfies approved issue ${issue.issueId}`],
    verificationCmd: issue.verificationCmd,
    state: "UNASSIGNED",
    assignedSlotId: null,
    assignee: null,
    checkpoint: null,
    createdAt: now,
  };

  let assignee: string | null = null;
  if (opts.assignTo) {
    assignee = opts.assignTo;
  } else if (opts.autoAssign) {
    const picked = autoAssignTeammate(Object.values(state.teammates), spawnedTask);
    assignee = picked?.teammateId ?? null;
  }

  if (assignee) {
    spawnedTask.assignee = assignee;
    spawnedTask.state = "QUEUED";
    issue.assignedTo = assignee;
    const tm = state.teammates[assignee];
    if (tm && !tm.activeTaskIds.includes(taskId)) {
      tm.activeTaskIds.push(taskId);
      if (issue.contractId && !tm.activeContracts.includes(issue.contractId)) {
        tm.activeContracts.push(issue.contractId);
      }
      tm.lastActiveAt = now;
    }
  }

  state.tasks[taskId] = spawnedTask;
  for (const glob of spawnedTask.ownershipGlobs) {
    state.ownershipLedger.push({
      glob,
      taskId,
      source: "contract",
      grantedAt: now,
    });
  }

  issue.spawnedTaskId = taskId;
  state.updatedAt = now;

  return {
    ok: true,
    message: assignee
      ? `Approved ${issueId} -> spawned ${taskId}, assigned to ${assignee}.`
      : `Approved ${issueId} -> spawned ${taskId} (UNASSIGNED).`,
    issue,
    spawnedTask,
    bumpedContract,
  };
}

export interface StalenessAlert {
  kind: "IDLE_TEAMMATE" | "STALE_TASK" | "UNUSED_QUOTA";
  targetId: string;
  message: string;
}

/** Detect idle teammates, stale heartbeats, and unused high-quota pools (SPEC Section 5.3). */
export function detectStaleness(
  state: KingdomState,
  opts: { idleMinutes?: number; staleMinutes?: number; nowMs?: number } = {}
): StalenessAlert[] {
  const idleMs = (opts.idleMinutes ?? 10) * 60_000;
  const staleMs = (opts.staleMinutes ?? 20) * 60_000;
  const nowMs = opts.nowMs ?? Date.now();
  const alerts: StalenessAlert[] = [];

  const openBacklog = Object.values(state.tasks).filter(
    (t) => t.state === "UNASSIGNED" || (t.state === "QUEUED" && !t.assignee)
  );
  const blockedOrExhausted = Object.values(state.teammates).some(
    (t) => t.quotaTier === "EXHAUSTED"
  );

  for (const tm of Object.values(state.teammates)) {
    const lastActiveMs = Date.parse(tm.lastActiveAt);
    const lastHbMs = Date.parse(tm.lastHeartbeatAt);
    if (
      tm.activeTaskIds.length === 0 &&
      openBacklog.length > 0 &&
      Number.isFinite(lastActiveMs) &&
      nowMs - lastActiveMs > idleMs
    ) {
      alerts.push({
        kind: "IDLE_TEAMMATE",
        targetId: tm.teammateId,
        message: `${tm.displayName} has been idle while ${openBacklog.length} task(s) wait in backlog.`,
      });
    }
    if (
      tm.activeTaskIds.length > 0 &&
      Number.isFinite(lastHbMs) &&
      nowMs - lastHbMs > staleMs
    ) {
      alerts.push({
        kind: "STALE_TASK",
        targetId: tm.teammateId,
        message: `${tm.displayName} has active task(s) [${tm.activeTaskIds.join(", ")}] with stale heartbeat.`,
      });
    }
    if (tm.quotaTier === "HIGH" && tm.activeTaskIds.length === 0 && blockedOrExhausted) {
      alerts.push({
        kind: "UNUSED_QUOTA",
        targetId: tm.teammateId,
        message: `${tm.displayName} has HIGH quota headroom while another teammate is exhausted.`,
      });
    }
  }

  return alerts;
}
