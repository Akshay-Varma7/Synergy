import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { checkOwnershipDiff, writeHybridContract } from "./contracts.js";
import { processScopeFlag } from "./scope-flags.js";
import type { ChunkTask, ExecutionPlan, MergeQueueEntry, SynergyState } from "./schemas.js";
import {
  computeQuotaDeltaPct,
  selectBestSlot,
  type SlotAdapter,
} from "./slot-manager.js";
import { saveState } from "./store.js";
import {
  commitCheckpoint,
  createTaskWorktree,
  listChangedFiles,
  mergeTaskBranch,
} from "./worktree.js";

export interface RunOptions {
  autoMerge?: boolean;
  dryRun?: boolean;
  maxAttemptsPerTask?: number;
  log?: (msg: string) => void;
}

export interface RunReport {
  completedTasks: string[];
  mergedTasks: string[];
  pendingMergeTasks: string[];
  pausedTasks: string[];
  failedTasks: string[];
  spawnedMissingDeps: string[];
  failovers: number;
  maxConcurrentRunning: number;
}

function runVerification(cmd: string, cwd: string): { ok: boolean; output: string } {
  try {
    const output = execSync(cmd, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    return { ok: true, output: output.trim().slice(-500) };
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    const text = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`.trim();
    return { ok: false, output: text.slice(-500) };
  }
}

export function buildWorkerPrompt(state: SynergyState, task: ChunkTask): string {
  const contracts = task.contractRefs
    .map((ref) => ref.split("@")[0])
    .map((id) => state.contracts[id])
    .filter(Boolean);

  const lines = [
    `# Synergy Chunk: ${task.taskId} — ${task.title}`,
    "",
    "## Task",
    task.description,
    "",
    "## Three-Ring Access Policy",
    `- WRITE_OWNED (edit freely): ${task.ownershipGlobs.join(", ")}`,
    `- READ_ONLY (inspect for context; trust interfaces, do NOT re-implement): ${task.readOnlyPaths.join(", ") || "."}`,
    "- OUT_OF_SCOPE: Do NOT modify files outside WRITE_OWNED. Instead, emit a ScopeFlag in your JSON result:",
    "  - CLAIM_UNOWNED_FILE (unowned shared file)",
    "  - AMENDMENT_REQUEST (change needed in a locked contract)",
    "  - MISSING_DEPENDENCY_TASK (capability no one is building yet — free slots will pick it up)",
    "",
  ];

  if (contracts.length > 0) {
    lines.push("## Frozen Contracts (Trust, Do Not Re-Implement)");
    for (const c of contracts) {
      lines.push(`- ${c.contractId}@${c.version}: ${c.title}`);
      for (const s of c.interfaceSummary) lines.push(`  * ${s}`);
      for (const inv of c.invariants) lines.push(`  ! invariant: ${inv}`);
    }
    lines.push("");
  }

  if (task.checkpoint) {
    lines.push(
      "## Resume Checkpoint (Previous Slot Hand-Off)",
      `- Branch: ${task.checkpoint.branch} (last commit: ${task.checkpoint.lastCommit ?? "none"})`,
      `- Summary: ${task.checkpoint.summary}`,
      task.checkpoint.lastError ? `- Last error: ${task.checkpoint.lastError}` : "",
      "Continue from the existing files in this worktree. Do NOT restart from scratch.",
      ""
    );
  }

  if (task.acceptanceCriteria.length > 0) {
    lines.push("## Acceptance Criteria", ...task.acceptanceCriteria.map((a) => `- ${a}`), "");
  }

  lines.push("## Verification Command", `\`${task.verificationCmd}\``);
  return lines.filter((l) => l !== undefined).join("\n");
}

/** Register a validated ExecutionPlan into state, write hybrid contracts, and lock ownership leases. */
export function applyPlanToState(repoRoot: string, state: SynergyState, plan: ExecutionPlan): void {
  state.lastPlan = plan;
  const now = new Date().toISOString();

  for (const contract of plan.contracts) {
    state.contracts[contract.contractId] = contract;
    writeHybridContract(repoRoot, contract);
    for (const glob of contract.ownershipGlobs) {
      state.ownershipLedger.push({
        glob,
        taskId: contract.ownerTaskId,
        source: "contract",
        grantedAt: now,
      });
    }
  }

  for (const chunk of plan.chunks) {
    state.tasks[chunk.taskId] = chunk;
    const hasContractLease = state.ownershipLedger.some((l) => l.taskId === chunk.taskId);
    if (!hasContractLease) {
      for (const glob of chunk.ownershipGlobs) {
        state.ownershipLedger.push({
          glob,
          taskId: chunk.taskId,
          source: "contract",
          grantedAt: now,
        });
      }
    }
  }
  saveState(repoRoot, state);
}

/** Execute all runnable tasks in state using the registered SlotAdapters with failover & contract gates. */
export async function executeQueue(
  repoRoot: string,
  state: SynergyState,
  adapters: Map<string, SlotAdapter>,
  opts: RunOptions = {}
): Promise<RunReport> {
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const maxAttempts = opts.maxAttemptsPerTask ?? 3;

  const report: RunReport = {
    completedTasks: [],
    mergedTasks: [],
    pendingMergeTasks: [],
    pausedTasks: [],
    failedTasks: [],
    spawnedMissingDeps: [],
    failovers: 0,
    maxConcurrentRunning: 0,
  };

  if (opts.dryRun) {
    log("[dry-run] Skipping worktree execution and worker calls.");
    return report;
  }

  // Refresh quota snapshots upfront so routing reflects current telemetry.
  for (const slot of state.slots) {
    const adapter = adapters.get(slot.slotId);
    if (!adapter) continue;
    const snap = await adapter.getQuota();
    if (snap) slot.quotaSnapshot = snap;
  }

  const inFlight = new Map<string, Promise<void>>();

  const runTaskOnSlot = async (
    task: ChunkTask,
    initialSlot: (typeof state.slots)[number],
    initialAdapter: SlotAdapter
  ): Promise<void> => {
    const { worktreePath, branch } = createTaskWorktree(
      repoRoot,
      task.taskId,
      state.integrationBranch
    );

    let attempts = task.checkpoint?.attempts ?? 0;
    let failoverFromSlotId: string | null = null;
    let activeSlot = initialSlot;
    let activeAdapter = initialAdapter;
    // Initial slot was already reserved before spawning this promise.
    let slotReserved = true;

    try {
      while (attempts < maxAttempts) {
        attempts += 1;
        task.state = "IN_PROGRESS";
        task.assignedSlotId = activeSlot.slotId;
        if (!slotReserved) {
          activeSlot.activeChunks += 1;
          slotReserved = true;
        }

        log(`[run] ${task.taskId} -> slot=${activeSlot.slotId} (attempt ${attempts}/${maxAttempts})`);
        const res = await activeAdapter.runChunk({
          task,
          worktreePath,
          prompt: buildWorkerPrompt(state, task),
        });

        activeSlot.activeChunks = Math.max(0, activeSlot.activeChunks - 1);
        slotReserved = false;
        if (res.quotaAfter) activeSlot.quotaSnapshot = res.quotaAfter;

        state.usageHistory.push({
          taskId: task.taskId,
          slotId: activeSlot.slotId,
          before: res.quotaBefore,
          after: res.quotaAfter,
          window5hDeltaPct: computeQuotaDeltaPct(res.quotaBefore, res.quotaAfter, "window5hRemainingPct"),
          windowWeeklyDeltaPct: computeQuotaDeltaPct(
            res.quotaBefore,
            res.quotaAfter,
            "windowWeeklyRemainingPct"
          ),
          tokens: res.tokens ?? null,
          durationMs: res.durationMs,
          succeeded: res.ok,
          failoverFromSlotId,
          recordedAt: new Date().toISOString(),
        });

        // Process any ScopeFlags emitted by the worker.
        let pausedByFlag = false;
        for (const rawFlag of res.flags) {
          const outcome = processScopeFlag(state, task.taskId, rawFlag);
          log(`[flag] ${outcome.flag.kind} -> ${outcome.flag.status} (${outcome.flag.resolutionNote ?? ""})`);
          if (outcome.spawnedTask) {
            report.spawnedMissingDeps.push(outcome.spawnedTask.taskId);
          }
          if (outcome.flag.kind === "AMENDMENT_REQUEST" && outcome.flag.breaking) {
            pausedByFlag = true;
          }
        }

        if (res.exhausted) {
          const lastCommit = commitCheckpoint(
            worktreePath,
            `synergy checkpoint: ${task.taskId} (slot ${activeSlot.slotId} exhausted)`
          );
          task.checkpoint = {
            branch,
            worktreePath,
            lastCommit,
            summary: res.summary,
            lastError: res.error ?? "Quota exhausted",
            attempts,
            updatedAt: new Date().toISOString(),
          };
          activeSlot.status = "EXHAUSTED";
          log(`[failover] ${activeSlot.slotId} EXHAUSTED mid-chunk; checkpointed ${lastCommit ?? "WIP"}.`);

          const fallbackSlot = selectBestSlot(state.slots, task);
          const fallbackAdapter = fallbackSlot ? adapters.get(fallbackSlot.slotId) : undefined;
          if (!fallbackSlot || !fallbackAdapter) {
            task.state = "QUEUED";
            log(`[failover] No fallback slot healthy right now; ${task.taskId} saved for resume.`);
            break;
          }

          failoverFromSlotId = activeSlot.slotId;
          activeSlot = fallbackSlot;
          activeAdapter = fallbackAdapter;
          activeSlot.activeChunks += 1;
          slotReserved = true;
          report.failovers += 1;
          log(`[failover] Resuming ${task.taskId} on slot=${activeSlot.slotId} from compact checkpoint.`);
          continue;
        }

        if (!res.ok) {
          activeSlot.recentFailureRate = Math.min(1, activeSlot.recentFailureRate + 0.15);
          task.checkpoint = {
            branch,
            worktreePath,
            lastCommit: commitCheckpoint(worktreePath, `synergy wip: ${task.taskId} attempt ${attempts}`),
            summary: res.summary,
            lastError: res.error ?? "Worker failed",
            attempts,
            updatedAt: new Date().toISOString(),
          };
          task.state = attempts >= maxAttempts ? "FAILED" : "QUEUED";
          if (task.state === "FAILED") report.failedTasks.push(task.taskId);
          break;
        }

        // If a breaking amendment paused this task, stop before merging.
        if (pausedByFlag) {
          task.state = "PAUSED_AMENDMENT";
          task.checkpoint = {
            branch,
            worktreePath,
            lastCommit: commitCheckpoint(worktreePath, `synergy paused: ${task.taskId} awaiting amendment`),
            summary: res.summary,
            lastError: null,
            attempts,
            updatedAt: new Date().toISOString(),
          };
          report.pausedTasks.push(task.taskId);
          break;
        }

        // Deterministic checks OUTSIDE the LLM loop: ownership diff + verification_cmd.
        const changedFiles = listChangedFiles(worktreePath, state.integrationBranch);
        const ownership = checkOwnershipDiff(changedFiles, task.ownershipGlobs);
        const verify = runVerification(task.verificationCmd, worktreePath);
        const commit = commitCheckpoint(worktreePath, `synergy: complete ${task.taskId}`);

        if (!ownership.passed) {
          log(
            `[gate:ownership] FAIL on ${task.taskId}: out-of-scope edits: ${ownership.violations.join(", ")}`
          );
          for (const file of ownership.violations) {
            processScopeFlag(state, task.taskId, {
              kind: "CLAIM_UNOWNED_FILE",
              filePath: file,
              reason: "Detected by post-run git diff ownership gate",
            });
          }
          task.checkpoint = {
            branch,
            worktreePath,
            lastCommit: commit,
            summary: res.summary,
            lastError: `Out-of-scope files modified: ${ownership.violations.join(", ")}`,
            attempts,
            updatedAt: new Date().toISOString(),
          };
          // Re-check ownership if unowned claims were auto-expanded.
          const recheck = checkOwnershipDiff(changedFiles, task.ownershipGlobs);
          if (!recheck.passed) {
            task.state = "PAUSED_AMENDMENT";
            report.pausedTasks.push(task.taskId);
            break;
          }
        }

        if (!verify.ok) {
          log(`[gate:verify] FAIL on ${task.taskId}: ${verify.output}`);
          task.checkpoint = {
            branch,
            worktreePath,
            lastCommit: commit,
            summary: res.summary,
            lastError: verify.output,
            attempts,
            updatedAt: new Date().toISOString(),
          };
          task.state = attempts >= maxAttempts ? "FAILED" : "QUEUED";
          if (task.state === "FAILED") report.failedTasks.push(task.taskId);
          continue;
        }

        // Task passed both deterministic gates -> queue for manual merge (default) or auto-merge.
        task.checkpoint = {
          branch,
          worktreePath,
          lastCommit: commit,
          summary: res.summary,
          lastError: null,
          attempts,
          updatedAt: new Date().toISOString(),
        };
        task.state = "READY_TO_MERGE";
        report.completedTasks.push(task.taskId);

        const entry: MergeQueueEntry = {
          entryId: `merge-${randomUUID().slice(0, 6)}`,
          taskId: task.taskId,
          branch,
          worktreePath,
          commit,
          verificationPassed: true,
          ownershipPassed: true,
          status: "PENDING",
          queuedAt: new Date().toISOString(),
          mergedAt: null,
        };
        state.mergeQueue.push(entry);

        if (opts.autoMerge) {
          const merged = mergeTaskBranch(repoRoot, branch, state.integrationBranch);
          if (merged.merged) {
            entry.status = "MERGED";
            entry.mergedAt = new Date().toISOString();
            task.state = "MERGED";
            report.mergedTasks.push(task.taskId);
            log(`[merge:auto] Merged ${task.taskId} -> ${state.integrationBranch} (${merged.commit})`);
          } else {
            entry.status = "FAILED";
            log(`[merge:auto] Conflict merging ${task.taskId}: ${merged.error}`);
            report.pendingMergeTasks.push(task.taskId);
          }
        } else {
          report.pendingMergeTasks.push(task.taskId);
          log(`[merge:queue] ${task.taskId} ready. Run: synergy merge ${task.taskId}`);
        }
        break;
      }
    } finally {
      if (slotReserved) {
        activeSlot.activeChunks = Math.max(0, activeSlot.activeChunks - 1);
      }
      saveState(repoRoot, state);
    }
  };

  while (true) {
    const runnable = Object.values(state.tasks).filter((t) => {
      if (inFlight.has(t.taskId)) return false;
      if (t.state !== "QUEUED" && t.state !== "UNASSIGNED") return false;
      return t.dependsOn.every((depId) => {
        const dep = state.tasks[depId];
        return !dep || dep.state === "READY_TO_MERGE" || dep.state === "MERGED";
      });
    });

    let launched = false;
    for (const task of runnable) {
      const slot = selectBestSlot(state.slots, task);
      if (!slot) {
        if (inFlight.size === 0) {
          log(`[pool] No healthy slot available for ${task.taskId}. Leaving in queue.`);
        }
        continue;
      }

      const adapter = adapters.get(slot.slotId);
      if (!adapter) {
        slot.status = "OFFLINE";
        launched = true;
        continue;
      }

      // Reserve slot atomically before yielding to the event loop.
      slot.activeChunks += 1;
      task.state = "IN_PROGRESS";
      task.assignedSlotId = slot.slotId;
      launched = true;

      const promise = runTaskOnSlot(task, slot, adapter).finally(() => {
        inFlight.delete(task.taskId);
      });
      inFlight.set(task.taskId, promise);
      if (inFlight.size > report.maxConcurrentRunning) {
        report.maxConcurrentRunning = inFlight.size;
      }
    }

    if (inFlight.size === 0) {
      if (!launched) break;
      continue;
    }

    await Promise.race(inFlight.values());
  }

  return report;
}

export function summarizeTokenBurn(state: SynergyState): {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  turns: number;
} {
  return state.usageHistory.reduce(
    (acc, u) => {
      if (u.tokens) {
        acc.inputTokens += u.tokens.inputTokens;
        acc.outputTokens += u.tokens.outputTokens;
        acc.thinkingTokens += u.tokens.thinkingTokens;
        acc.cacheReadTokens += u.tokens.cacheReadTokens;
        acc.totalTokens += u.tokens.totalTokens;
        acc.turns += u.tokens.numTurns;
      }
      return acc;
    },
    {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      turns: 0,
    }
  );
}

export function formatUsageReport(state: SynergyState): string {
  if (state.usageHistory.length === 0) return "No usage records yet.";
  const lines = ["Quota & Execution Report:"];
  for (const u of state.usageHistory) {
    const delta =
      u.window5hDeltaPct !== null ? `${u.window5hDeltaPct}% (5h)` : "n/a (check agy usage --json)";
    const tokenPart =
      u.tokens && u.tokens.totalTokens > 0 ? ` | tokens=${u.tokens.totalTokens}` : "";
    const failover = u.failoverFromSlotId ? ` [resumed from ${u.failoverFromSlotId}]` : "";
    lines.push(
      `  - ${u.taskId} | slot=${u.slotId} | ok=${u.succeeded} | burn=${delta}${tokenPart} | ${u.durationMs}ms${failover}`
    );
  }
  const totals = summarizeTokenBurn(state);
  if (totals.totalTokens > 0) {
    lines.push(
      `  Total tokens: ${totals.totalTokens} (in=${totals.inputTokens}, out=${totals.outputTokens}, think=${totals.thinkingTokens}, cache=${totals.cacheReadTokens}, turns=${totals.turns})`
    );
  }
  return lines.join("\n");
}
