#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmPlanInteractive, formatPlanSummary, generatePlanWithAgy } from "./planner.js";
import { applyPlanToState, executeQueue, formatUsageReport } from "./runner.js";
import { approveAmendment } from "./scope-flags.js";
import { LocalAgyAdapter, MockSlotAdapter, type SlotAdapter } from "./slot-manager.js";
import { initSynergyDir, loadState, saveState, statePath } from "./store.js";
import { isGitRepo, mergeTaskBranch } from "./worktree.js";

function parseFlags(args: string[]): { positionals: string[]; flags: Set<string> } {
  const positionals: string[] = [];
  const flags = new Set<string>();
  for (const a of args) {
    if (a.startsWith("--")) flags.add(a);
    else positionals.push(a);
  }
  return { positionals, flags };
}

function printHelp(): void {
  console.log(`Synergy v0.1 — Multi-Quota AI Orchestrator & Contract-First Runner

Usage:
  synergy init                         Initialize .synergy/ state in current git repo
  synergy status                       Show slots, quotas, tasks, flags, and merge queue
  synergy plan "<goal>"                Generate ExecutionPlan + hybrid contracts via agy
  synergy run "<goal>" [options]       Plan (with approval prompt) and run worker chunks
    --auto                             Skip human approval prompt for plan
    --auto-merge                       Auto-merge passing chunks into synergy/main
    --dry-run                          Save plan & contracts without executing chunks
  synergy merge [task-id]              Manually merge ready chunk(s) into synergy/main
  synergy flags                        List ScopeFlags (claims, amendments, missing deps)
  synergy approve <flag-id>            Approve a pending AMENDMENT_REQUEST & bump contract
  synergy demo                         Run deterministic failover + ScopeFlag walking skeleton
`);
}

async function printStatus(repoRoot: string): Promise<void> {
  const state = loadState(repoRoot);
  let refreshed = false;

  for (const s of state.slots) {
    if (s.backendType === "local_agy") {
      const snap = await new LocalAgyAdapter(s.slotId).getQuota();
      if (snap) {
        s.quotaSnapshot = snap;
        refreshed = true;
      }
    }
  }
  if (refreshed && existsSync(statePath(repoRoot))) {
    saveState(repoRoot, state);
  }

  console.log(`Synergy v${state.version} | integration branch: ${state.integrationBranch}\n`);

  console.log("Slots:");
  for (const s of state.slots) {
    const q5 = s.quotaSnapshot?.window5hRemainingPct ?? null;
    const qw = s.quotaSnapshot?.windowWeeklyRemainingPct ?? null;
    const parts: string[] = [];
    if (q5 !== null) parts.push(`5h=${q5}%`);
    if (qw !== null) parts.push(`weekly=${qw}%`);
    if (s.quotaSnapshot?.resetsAt) parts.push(`resets=${s.quotaSnapshot.resetsAt}`);
    const quota = parts.length > 0 ? parts.join(", ") : "unknown";
    console.log(`  - ${s.slotId} [${s.backendType}] ${s.status} | ${quota}`);
  }

  const tasks = Object.values(state.tasks);
  console.log(`\nTasks (${tasks.length}):`);
  for (const t of tasks) {
    const src = t.source === "missing_dependency" ? " [MISSING_DEP]" : "";
    console.log(`  - ${t.taskId} [${t.state}]${src} ${t.title} (owns: ${t.ownershipGlobs.join(", ")})`);
  }

  const pendingMerge = state.mergeQueue.filter((m) => m.status === "PENDING");
  console.log(`\nMerge Queue (${pendingMerge.length} pending):`);
  for (const m of pendingMerge) {
    console.log(`  - ${m.taskId} (${m.branch} @ ${m.commit ?? "wip"})`);
  }

  const pendingFlags = state.flags.filter((f) => f.status === "PENDING");
  console.log(`\nScope Flags (${state.flags.length} total, ${pendingFlags.length} pending):`);
  for (const f of state.flags) {
    console.log(`  - ${f.flagId} [${f.kind}:${f.status}] task=${f.taskId} ${f.resolutionNote ?? ""}`);
  }
}

async function runDemo(): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), "synergy-demo-"));
  try {
    console.log(`Running Synergy Phase 1 v0.1 walking-skeleton demo in ${tempRoot}\n`);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: tempRoot, stdio: "ignore" });

    git("init", "-b", "main");
    git("config", "user.email", "demo@synergy.local");
    git("config", "user.name", "Synergy Demo");
    mkdirSync(join(tempRoot, "src", "shared"), { recursive: true });
    mkdirSync(join(tempRoot, "src", "server"), { recursive: true });
    mkdirSync(join(tempRoot, "src", "client"), { recursive: true });
    writeFileSync(join(tempRoot, "README.md"), "# Notes Demo\n", "utf8");
    git("add", "-A");
    git("commit", "-m", "initial commit");

    const state = initSynergyDir(tempRoot);
    state.slots = [
      {
        slotId: "slot-a",
        displayName: "Primary Slot (Mock - Resets Soonest)",
        backendType: "mock",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: {
          window5hRemainingPct: 65,
          windowWeeklyRemainingPct: 60,
          resetsAt: new Date(Date.now() + 20 * 60_000).toISOString(),
          confidence: "mock",
          capturedAt: new Date().toISOString(),
        },
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
      {
        slotId: "slot-b",
        displayName: "Backup Slot (Mock - Healthy)",
        backendType: "mock",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: {
          window5hRemainingPct: 80,
          windowWeeklyRemainingPct: 75,
          resetsAt: new Date(Date.now() + 10 * 3_600_000).toISOString(),
          confidence: "mock",
          capturedAt: new Date().toISOString(),
        },
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
    ];

    const now = new Date().toISOString();
    applyPlanToState(tempRoot, state, {
      goalId: "goal-demo",
      goal: "Build a contracted Notes API + client",
      topology: "PARALLEL",
      rationale: "Disjoint modules (server/ vs client/) guarded by notes-api@1.0.0 contract.",
      contracts: [
        {
          contractId: "notes-api",
          version: "1.0.0",
          status: "LOCKED",
          ownerTaskId: "server-api",
          title: "Notes HTTP API Contract",
          schemaPaths: [],
          ownershipGlobs: ["src/server/**"],
          readOnlyRefs: ["src/shared/**"],
          interfaceSummary: ["GET /notes -> Note[]", "POST /notes {title} -> Note"],
          invariants: ["Empty title returns 400"],
          verificationCmd: "test -f src/server/api.ts",
          consumers: ["client-app"],
        },
      ],
      chunks: [
        {
          taskId: "server-api",
          goalId: "goal-demo",
          title: "Implement Notes API endpoints",
          description: "Create src/server/api.ts matching notes-api@1.0.0",
          source: "planned",
          modelTier: "balanced",
          effortLevel: "medium",
          contractRefs: ["notes-api@1.0.0"],
          dependsOn: [],
          ownershipGlobs: ["src/server/**"],
          readOnlyPaths: ["src/shared/**"],
          acceptanceCriteria: ["GET and POST /notes implemented"],
          verificationCmd: "test -f src/server/api.ts",
          state: "QUEUED",
          assignedSlotId: null,
          checkpoint: null,
          createdAt: now,
        },
        {
          taskId: "client-app",
          goalId: "goal-demo",
          title: "Implement Notes client",
          description: "Create src/client/app.ts consuming notes-api@1.0.0",
          source: "planned",
          modelTier: "light",
          effortLevel: "low",
          contractRefs: ["notes-api@1.0.0"],
          dependsOn: [],
          ownershipGlobs: ["src/client/**"],
          readOnlyPaths: ["src/server/**"],
          acceptanceCriteria: ["Consumes notes-api@1.0.0 without re-implementing server"],
          verificationCmd: "test -f src/client/app.ts",
          state: "QUEUED",
          assignedSlotId: null,
          checkpoint: null,
          createdAt: now,
        },
      ],
      createdAt: now,
    });

    const adapters = new Map<string, SlotAdapter>([
      [
        "slot-a",
        new MockSlotAdapter({
          slotId: "slot-a",
          remaining5hPct: 65,
          resetsAt: new Date(Date.now() + 20 * 60_000).toISOString(),
          handler: async (req) => {
            // Simulate mid-chunk exhaustion on server-api after saving partial work.
            mkdirSync(join(req.worktreePath, "src/server"), { recursive: true });
            writeFileSync(join(req.worktreePath, "src/server/wip.txt"), "partial progress", "utf8");
            return {
              ok: false,
              exhausted: true,
              burn5hPct: 65,
              summary: "Saved partial API scaffold before hitting 5h quota window.",
              error: "429 quota exhausted",
            };
          },
        }),
      ],
      [
        "slot-b",
        new MockSlotAdapter({
          slotId: "slot-b",
          remaining5hPct: 80,
          resetsAt: new Date(Date.now() + 10 * 3_600_000).toISOString(),
          handler: async (req) => {
            if (req.task.taskId === "server-api") {
              mkdirSync(join(req.worktreePath, "src/server"), { recursive: true });
              writeFileSync(
                join(req.worktreePath, "src/server/api.ts"),
                "export const routes = ['GET /notes', 'POST /notes'];\n",
                "utf8"
              );
              return {
                ok: true,
                burn5hPct: 6,
                summary: "Resumed from checkpoint and completed Notes API.",
              };
            }
            if (req.task.taskId === "client-app") {
              mkdirSync(join(req.worktreePath, "src/client"), { recursive: true });
              writeFileSync(
                join(req.worktreePath, "src/client/app.ts"),
                "export const apiRef = 'notes-api@1.0.0';\n",
                "utf8"
              );
              return {
                ok: true,
                burn5hPct: 4,
                summary: "Built Notes client and flagged missing DELETE endpoint.",
                flags: [
                  {
                    kind: "MISSING_DEPENDENCY_TASK",
                    capabilityKey: "notes-delete-endpoint",
                    title: "Add DELETE /notes/:id endpoint",
                    description: "Client needs delete action; no active task is building it yet.",
                    suggestedGlobs: ["src/server/delete/**"],
                    suggestedVerificationCmd: "test -f src/server/delete/handler.ts",
                    contractRef: "notes-api@1.0.0",
                  },
                ],
              };
            }
            // Picked up spawned missing dependency automatically!
            mkdirSync(join(req.worktreePath, "src/server/delete"), { recursive: true });
            writeFileSync(
              join(req.worktreePath, "src/server/delete/handler.ts"),
              "export const deleteNote = (id: string) => ({ deleted: id });\n",
              "utf8"
            );
            return {
              ok: true,
              burn5hPct: 3,
              summary: "Picked up unclaimed missing dependency and implemented DELETE handler.",
            };
          },
        }),
      ],
    ]);

    const report = await executeQueue(tempRoot, state, adapters, { autoMerge: false });
    console.log("\n=== Demo Summary ===");
    console.log(`Completed:            ${report.completedTasks.join(", ")}`);
    console.log(`Pending manual merge: ${report.pendingMergeTasks.join(", ")}`);
    console.log(`Failovers:            ${report.failovers}`);
    console.log(`Spawned missing deps: ${report.spawnedMissingDeps.join(", ")}`);
    console.log("\n" + formatUsageReport(state));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const cmd = positionals[0] ?? "help";
  const repoRoot = process.cwd();

  if (cmd === "help" || flags.has("--help") || flags.has("-h")) {
    printHelp();
    return;
  }

  if (cmd === "demo") {
    await runDemo();
    return;
  }

  if (cmd === "init") {
    if (!isGitRepo(repoRoot)) {
      console.error("Error: current directory is not a git repository.");
      process.exit(1);
    }
    initSynergyDir(repoRoot);
    console.log("Initialized .synergy/ state in", repoRoot);
    return;
  }

  if (cmd === "status") {
    await printStatus(repoRoot);
    return;
  }

  if (cmd === "flags") {
    const state = loadState(repoRoot);
    if (state.flags.length === 0) {
      console.log("No scope flags recorded.");
      return;
    }
    for (const f of state.flags) {
      console.log(JSON.stringify(f, null, 2));
    }
    return;
  }

  if (cmd === "approve") {
    const flagId = positionals[1];
    if (!flagId) {
      console.error("Usage: synergy approve <flag-id>");
      process.exit(1);
    }
    const state = loadState(repoRoot);
    const res = approveAmendment(state, flagId, repoRoot);
    saveState(repoRoot, state);
    console.log(res.message);
    if (!res.approved) process.exit(1);
    return;
  }

  if (cmd === "merge") {
    const targetTask = positionals[1];
    const state = loadState(repoRoot);
    const pending = state.mergeQueue.filter(
      (m) => m.status === "PENDING" && (!targetTask || m.taskId === targetTask)
    );
    if (pending.length === 0) {
      console.log("No pending chunks to merge.");
      return;
    }
    for (const entry of pending) {
      const res = mergeTaskBranch(repoRoot, entry.branch, state.integrationBranch);
      if (res.merged) {
        entry.status = "MERGED";
        entry.mergedAt = new Date().toISOString();
        if (state.tasks[entry.taskId]) state.tasks[entry.taskId].state = "MERGED";
        console.log(`Merged ${entry.taskId} -> ${state.integrationBranch} (${res.commit})`);
      } else {
        entry.status = "FAILED";
        console.error(`Failed to merge ${entry.taskId}: ${res.error}`);
      }
    }
    saveState(repoRoot, state);
    return;
  }

  if (cmd === "plan" || cmd === "run") {
    const goal = positionals.slice(1).join(" ").trim();
    if (!goal) {
      console.error(`Usage: synergy ${cmd} "<goal>"`);
      process.exit(1);
    }
    if (!isGitRepo(repoRoot)) {
      console.error("Error: run inside a git repository.");
      process.exit(1);
    }
    const state = initSynergyDir(repoRoot);
    const plan = generatePlanWithAgy(goal, repoRoot);

    if (cmd === "plan") {
      applyPlanToState(repoRoot, state, plan);
      console.log(formatPlanSummary(plan));
      return;
    }

    const approved = flags.has("--auto") ? true : await confirmPlanInteractive(plan);
    if (!approved) {
      console.log("Plan aborted — no worker tokens spent.");
      return;
    }

    applyPlanToState(repoRoot, state, plan);
    const adapters = new Map<string, SlotAdapter>([
      ["local-agy", new LocalAgyAdapter("local-agy")],
    ]);
    await executeQueue(repoRoot, state, adapters, {
      autoMerge: flags.has("--auto-merge"),
      dryRun: flags.has("--dry-run"),
    });
    console.log("\n" + formatUsageReport(state));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error("Synergy error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
