import { randomUUID } from "node:crypto";
import { bumpSemver, findConflictingLease, writeHybridContract } from "./contracts.js";
import type { ChunkTask, ScopeFlag, SynergyState } from "./schemas.js";

export type RawWorkerFlag =
  | {
      kind: "CLAIM_UNOWNED_FILE";
      filePath: string;
      reason?: string;
    }
  | {
      kind: "AMENDMENT_REQUEST";
      contractId: string;
      current: string;
      needed: string;
      reason?: string;
      breaking?: boolean;
    }
  | {
      kind: "MISSING_DEPENDENCY_TASK";
      capabilityKey: string;
      title: string;
      description: string;
      suggestedGlobs: string[];
      suggestedVerificationCmd?: string;
      contractRef?: string;
    };

export interface FlagProcessSummary {
  flag: ScopeFlag;
  spawnedTask?: ChunkTask;
}

function makeFlagId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 6)}`;
}

function normalizeCapabilityKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
}

/**
 * Process a ScopeFlag emitted by a worker chunk against the 3-ring ledger:
 * - CLAIM_UNOWNED_FILE: auto-expand if unowned, else escalate to AMENDMENT_REQUEST
 * - AMENDMENT_REQUEST: queue for 1-command approval (pauses task if breaking)
 * - MISSING_DEPENDENCY_TASK: deduplicate against active/queued tasks ("no one is building yet" ledger)
 *   and enqueue as UNASSIGNED for any free/idle slot to pick up.
 */
export function processScopeFlag(
  state: SynergyState,
  taskId: string,
  raw: RawWorkerFlag,
  now = new Date().toISOString()
): FlagProcessSummary {
  if (raw.kind === "CLAIM_UNOWNED_FILE") {
    const conflict = findConflictingLease(state.ownershipLedger, raw.filePath, taskId);
    if (conflict) {
      const escalated: ScopeFlag = {
        flagId: makeFlagId("amend"),
        kind: "AMENDMENT_REQUEST",
        taskId,
        contractId: conflict.taskId,
        current: `Owned exclusively by ${conflict.taskId} (${conflict.glob})`,
        needed: `Shared or transferred write access to ${raw.filePath}`,
        reason: raw.reason ?? "Auto-escalated from overlapping file claim",
        breaking: true,
        status: "PENDING",
        createdAt: now,
        resolutionNote: "Escalated automatically to avoid parallel write conflict.",
      };
      state.flags.push(escalated);
      const task = state.tasks[taskId];
      if (task) task.state = "PAUSED_AMENDMENT";
      return { flag: escalated };
    }

    state.ownershipLedger.push({
      glob: raw.filePath,
      taskId,
      source: "auto_expanded",
      grantedAt: now,
    });
    const task = state.tasks[taskId];
    if (task && !task.ownershipGlobs.includes(raw.filePath)) {
      task.ownershipGlobs.push(raw.filePath);
    }

    const flag: ScopeFlag = {
      flagId: makeFlagId("claim"),
      kind: "CLAIM_UNOWNED_FILE",
      taskId,
      filePath: raw.filePath,
      reason: raw.reason ?? "Needed unowned file inside task scope",
      status: "AUTO_EXPANDED",
      createdAt: now,
      resolutionNote: "No active chunk owned this file; ownership lease auto-expanded.",
    };
    state.flags.push(flag);
    return { flag };
  }

  if (raw.kind === "AMENDMENT_REQUEST") {
    const breaking = Boolean(raw.breaking);
    const flag: ScopeFlag = {
      flagId: makeFlagId("amend"),
      kind: "AMENDMENT_REQUEST",
      taskId,
      contractId: raw.contractId,
      current: raw.current,
      needed: raw.needed,
      reason: raw.reason ?? "Worker requested contract amendment",
      breaking,
      status: "PENDING",
      createdAt: now,
    };
    state.flags.push(flag);

    const contract = state.contracts[raw.contractId];
    if (contract) {
      contract.status = "AMENDMENT_PENDING";
    }
    if (breaking && state.tasks[taskId]) {
      state.tasks[taskId].state = "PAUSED_AMENDMENT";
    }
    return { flag };
  }

  // MISSING_DEPENDENCY_TASK — "is anyone already building this?" check
  const capKey = normalizeCapabilityKey(raw.capabilityKey);
  const existingTask = Object.values(state.tasks).find(
    (t) =>
      (t.capabilityKey && normalizeCapabilityKey(t.capabilityKey) === capKey) ||
      t.title.trim().toLowerCase() === raw.title.trim().toLowerCase()
  );

  if (existingTask) {
    const dupFlag: ScopeFlag = {
      flagId: makeFlagId("dep"),
      kind: "MISSING_DEPENDENCY_TASK",
      taskId,
      capabilityKey: capKey,
      title: raw.title,
      description: raw.description,
      suggestedGlobs: raw.suggestedGlobs,
      suggestedVerificationCmd: raw.suggestedVerificationCmd ?? "echo 'verify missing dependency'",
      contractRef: raw.contractRef,
      status: "DUPLICATE",
      linkedTaskId: existingTask.taskId,
      createdAt: now,
      resolutionNote: `Already tracked by task ${existingTask.taskId} (${existingTask.state}).`,
    };
    state.flags.push(dupFlag);
    return { flag: dupFlag };
  }

  const newTaskId = `dep-${capKey}`.slice(0, 48);
  const goalId = state.tasks[taskId]?.goalId ?? state.lastPlan?.goalId ?? "goal-default";
  const spawnedTask: ChunkTask = {
    taskId: newTaskId,
    goalId,
    title: raw.title,
    description: `${raw.description}\n\n(Requested by ${taskId} — no one was building this yet.)`,
    source: "missing_dependency",
    modelTier: "balanced",
    effortLevel: "medium",
    contractRefs: raw.contractRef ? [raw.contractRef] : [],
    tags: [],
    dependsOn: [],
    ownershipGlobs: raw.suggestedGlobs,
    readOnlyPaths: ["."],
    acceptanceCriteria: [`Satisfies dependency '${capKey}' requested by ${taskId}`],
    verificationCmd: raw.suggestedVerificationCmd ?? "echo 'verify missing dependency'",
    capabilityKey: capKey,
    state: "UNASSIGNED",
    assignedSlotId: null,
    assignee: null,
    checkpoint: null,
    createdAt: now,
  };

  state.tasks[spawnedTask.taskId] = spawnedTask;
  for (const glob of spawnedTask.ownershipGlobs) {
    state.ownershipLedger.push({
      glob,
      taskId: spawnedTask.taskId,
      source: "contract",
      grantedAt: now,
    });
  }

  const flag: ScopeFlag = {
    flagId: makeFlagId("dep"),
    kind: "MISSING_DEPENDENCY_TASK",
    taskId,
    capabilityKey: capKey,
    title: raw.title,
    description: raw.description,
    suggestedGlobs: raw.suggestedGlobs,
    suggestedVerificationCmd: spawnedTask.verificationCmd,
    contractRef: raw.contractRef,
    status: "QUEUED",
    linkedTaskId: spawnedTask.taskId,
    createdAt: now,
    resolutionNote: `No active task matched '${capKey}'. Added ${spawnedTask.taskId} to queue as UNASSIGNED for any free slot.`,
  };
  state.flags.push(flag);
  return { flag, spawnedTask };
}

/** Approve a pending AMENDMENT_REQUEST, bump contract version, and rewrite hybrid contract files. */
export function approveAmendment(
  state: SynergyState,
  flagId: string,
  repoRoot?: string
): { approved: boolean; message: string; newVersion?: string } {
  const flag = state.flags.find((f) => f.flagId === flagId);
  if (!flag || flag.kind !== "AMENDMENT_REQUEST") {
    return { approved: false, message: `Amendment flag '${flagId}' not found.` };
  }
  if (flag.status !== "PENDING") {
    return { approved: false, message: `Amendment '${flagId}' is already ${flag.status}.` };
  }

  const contract = state.contracts[flag.contractId];
  let newVersion: string | undefined;
  if (contract) {
    newVersion = bumpSemver(contract.version, flag.breaking);
    contract.version = newVersion;
    contract.status = "LOCKED";
    contract.interfaceSummary.push(`[v${newVersion}] ${flag.needed}`);
    if (repoRoot) {
      writeHybridContract(repoRoot, contract);
    }
  }

  flag.status = "APPROVED";
  flag.newVersion = newVersion;
  flag.resolutionNote = newVersion
    ? `Approved and bumped ${flag.contractId} to ${newVersion}.`
    : "Approved (no matching contract manifest found; note recorded).";

  const task = state.tasks[flag.taskId];
  if (task && task.state === "PAUSED_AMENDMENT") {
    task.state = "QUEUED";
  }

  return { approved: true, message: flag.resolutionNote, newVersion };
}
