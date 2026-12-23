#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatBenchmarkReport, runNotesBenchmark } from "./benchmark.js";
import { checkOwnershipDiff, writeHybridContract } from "./contracts.js";
import {
  createIssueProposalAsync,
  resolveIssue,
  runAgySemanticConflictCheck,
  toQuotaTier,
} from "./kingdom.js";
import { confirmPlanInteractive, formatPlanSummary, generatePlanWithAgy } from "./planner.js";
import { RelayClient } from "./relay-client.js";
import { startRelayServer } from "./relay-server.js";
import { applyPlanToState, executeQueue, formatUsageReport } from "./runner.js";
import { approveAmendment } from "./scope-flags.js";
import type { ContainerRuntime, KingdomState, WorkerSlot } from "./schemas.js";
import { createAdapterForSlot, LocalAgyAdapter, MockSlotAdapter, type SlotAdapter } from "./slot-manager.js";
import { initSynergyDir, loadState, saveState, statePath, synergyDir } from "./store.js";
import { pushTaskBranch, startAutoSyncWatcher, syncIntegrationBranch } from "./sync.js";
import { commitCheckpoint, createTaskWorktree, isGitRepo, listChangedFiles, mergeTaskBranch } from "./worktree.js";

function parseFlags(args: string[]): {
  positionals: string[];
  flags: Set<string>;
  options: Map<string, string>;
} {
  const positionals: string[] = [];
  const flags = new Set<string>();
  const options = new Map<string, string>();
  const valueFlags = new Set([
    "--image",
    "--home",
    "--runtime",
    "--concurrency",
    "--network",
    "--agy-bin",
    "--port",
    "--host",
    "--goal",
    "--id",
    "--name",
    "--skills",
    "--remote",
    "--relay",
    "--interval",
    "--desc",
    "--files",
    "--contract",
    "--change",
    "--tags",
    "--verify",
    "--assign",
    "--note",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        options.set(a.slice(0, eq), a.slice(eq + 1));
      } else if (valueFlags.has(a) && i + 1 < args.length) {
        options.set(a, args[i + 1]);
        i += 1;
      } else {
        flags.add(a);
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags, options };
}

function splitCsv(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function printHelp(): void {
  console.log(`Synergy v0.2 — Multi-Quota AI Orchestrator, Kingdom Relay & Contract Sync

Usage:
  synergy init                         Initialize .synergy/ state in current git repo
  synergy status                       Show slots, quotas, tasks, flags, and merge queue
  synergy slot list                    List configured worker slots
  synergy slot add <id> --image <img> --home <dir> [--runtime auto|docker|podman] [--concurrency N] [--agy-bin <path>]
  synergy slot remove <id>             Remove a configured worker slot
  synergy plan "<goal>"                Generate ExecutionPlan + hybrid contracts via agy
  synergy run "<goal>" [options]       Plan (with approval prompt) and run worker chunks
    --auto                             Skip human approval prompt for plan
    --auto-merge                       Auto-merge passing chunks into synergy/main
    --dry-run                          Save plan & contracts without executing chunks
  synergy merge [task-id]              Manually merge ready chunk(s) into synergy/main
  synergy flags                        List ScopeFlags (claims, amendments, missing deps)
  synergy approve <flag-id>            Approve a pending AMENDMENT_REQUEST & bump contract
  synergy bench [--real]               Run 3-mode Notes demo benchmark (mock default, --real uses agy)
  synergy demo                         Run deterministic failover + ScopeFlag walking skeleton

Kingdom / Bridge (Phase 2–3):
  synergy relay [--port 4177] [--host 127.0.0.1] [--goal "..."] [--semantic]
  synergy join <relay-url> [--id <id>] [--name <name>] [--skills a,b] [--remote origin]
  synergy next                         Pull next assigned task + contracts into local worktree
  synergy submit <task-id>             Validate gate, push branch (if remote), notify relay
  synergy issue "<title>" [--files a,b] [--contract id] [--change "..."] [--breaking] [--semantic] [--tags a,b]
  synergy resolve <issue-id> --approve|--defer|--reject [--assign <id>|--auto] [--note "..."]
  synergy sync                         Fetch & fast-forward synergy/main from configured git remote
  synergy watch [--relay <url>] [--interval <sec>]  Auto-sync via relay WS with polling fallback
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
          tags: ["backend"],
          dependsOn: [],
          ownershipGlobs: ["src/server/**"],
          readOnlyPaths: ["src/shared/**"],
          acceptanceCriteria: ["GET and POST /notes implemented"],
          verificationCmd: "test -f src/server/api.ts",
          state: "QUEUED",
          assignedSlotId: null,
          assignee: null,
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
          tags: ["frontend"],
          dependsOn: [],
          ownershipGlobs: ["src/client/**"],
          readOnlyPaths: ["src/server/**"],
          acceptanceCriteria: ["Consumes notes-api@1.0.0 without re-implementing server"],
          verificationCmd: "test -f src/client/app.ts",
          state: "QUEUED",
          assignedSlotId: null,
          assignee: null,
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
  const { positionals, flags, options } = parseFlags(process.argv.slice(2));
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

  if (cmd === "bench") {
    const report = await runNotesBenchmark({ real: flags.has("--real") });
    console.log("\n" + formatBenchmarkReport(report));
    return;
  }

  if (cmd === "slot") {
    const sub = positionals[1] ?? "list";
    const state = initSynergyDir(repoRoot);
    if (sub === "list") {
      for (const s of state.slots) {
        const extra = s.container ? ` image=${s.container.image} home=${s.container.homeDir}` : "";
        console.log(`  - ${s.slotId} [${s.backendType}] ${s.status} maxPar=${s.maxConcurrency}${extra}`);
      }
      return;
    }
    if (sub === "add") {
      const slotId = positionals[2];
      const image = options.get("--image");
      const homeDir = options.get("--home");
      if (!slotId || !image || !homeDir) {
        console.error(
          "Usage: synergy slot add <id> --image <img> --home <dir> [--runtime auto|docker|podman] [--concurrency N]"
        );
        process.exit(1);
      }
      const runtime = (options.get("--runtime") ?? "auto") as ContainerRuntime;
      const maxConcurrency = Math.max(1, Number(options.get("--concurrency") ?? "1") || 1);
      const slot: WorkerSlot = {
        slotId,
        displayName: `Container Slot (${slotId})`,
        backendType: "docker_container",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: null,
        maxConcurrency,
        activeChunks: 0,
        recentFailureRate: 0,
        container: {
          runtime,
          image,
          homeDir: resolve(homeDir),
          containerWorkdir: "/workspace",
          containerHome: "/home/synergy",
          network: options.get("--network"),
          extraArgs: [],
          agyBinary: "agy",
          hostAgyPath: options.get("--agy-bin") ? resolve(options.get("--agy-bin") as string) : undefined,
        },
      };
      state.slots = state.slots.filter((s) => s.slotId !== slotId);
      state.slots.push(slot);
      saveState(repoRoot, state);
      console.log(`Added container slot '${slotId}' (${runtime}, image=${image}, home=${slot.container?.homeDir}).`);
      return;
    }
    if (sub === "remove") {
      const slotId = positionals[2];
      if (!slotId) {
        console.error("Usage: synergy slot remove <id>");
        process.exit(1);
      }
      const before = state.slots.length;
      state.slots = state.slots.filter((s) => s.slotId !== slotId);
      saveState(repoRoot, state);
      console.log(state.slots.length < before ? `Removed slot '${slotId}'.` : `Slot '${slotId}' not found.`);
      return;
    }
    console.error(`Unknown slot subcommand: ${sub}`);
    process.exit(1);
  }

  if (cmd === "relay") {
    const port = Number(options.get("--port") ?? "4177");
    const host = options.get("--host") ?? "127.0.0.1";
    const goal = options.get("--goal") ?? "Hackathon Kingdom";
    const server = await startRelayServer({
      port,
      host,
      goal,
      dataDir: join(synergyDir(repoRoot), "relay"),
      repoRoot,
      semanticConflicts: flags.has("--semantic"),
    });
    console.log(`Synergy Kingdom Relay listening on ${server.url} (WS: ${server.wsUrl})`);
    console.log(`Dashboard UI: ${server.url}/ (semantic Layer 2: ${flags.has("--semantic") ? "ON" : "opt-in"})`);
    console.log("Zero credentials are stored or transmitted. Press Ctrl+C to stop.");
    const shutdown = async () => {
      await server.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await new Promise(() => {});
  }

  if (cmd === "join") {
    const relayUrl = positionals[1];
    if (!relayUrl) {
      console.error("Usage: synergy join <relay-url> [--id <id>] [--name <name>] [--skills a,b]");
      process.exit(1);
    }
    const state = initSynergyDir(repoRoot);
    const defaultId = hostname().toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    const teammateId = options.get("--id") ?? defaultId;
    const displayName = options.get("--name") ?? teammateId;
    const skills = splitCsv(options.get("--skills"));
    const remoteName = options.get("--remote") ?? "origin";

    state.kingdom = {
      relayUrl,
      teammateId,
      displayName,
      skills,
      remoteName,
      staleTaskMinutes: 20,
      idleTeammateMinutes: 10,
    };
    saveState(repoRoot, state);

    const quotaSnap = await new LocalAgyAdapter("local-agy").getQuota();
    const client = new RelayClient(relayUrl);
    const res = await client.join({
      teammateId,
      displayName,
      skills,
      quotaTier: toQuotaTier(quotaSnap),
      resetsAt: quotaSnap?.resetsAt ?? null,
    });
    if (res.ok && res.data) {
      console.log(`Joined Kingdom '${res.data.kingdomGoal}' at ${relayUrl} as ${teammateId} (quotaTier=${toQuotaTier(quotaSnap)}).`);
    } else {
      console.log(`Saved Kingdom config locally for ${relayUrl}. ${res.error ?? ""}`);
    }
    return;
  }

  if (cmd === "sync") {
    if (!isGitRepo(repoRoot)) {
      console.error("Error: run inside a git repository.");
      process.exit(1);
    }
    const state = loadState(repoRoot);
    const remoteName = state.kingdom?.remoteName ?? "origin";
    const res = syncIntegrationBranch(repoRoot, state.integrationBranch, remoteName);
    console.log(res.message);
    return;
  }

  if (cmd === "watch") {
    if (!isGitRepo(repoRoot)) {
      console.error("Error: run inside a git repository.");
      process.exit(1);
    }
    const state = loadState(repoRoot);
    const relayUrl = options.get("--relay") ?? state.kingdom?.relayUrl;
    const remoteName = options.get("--remote") ?? state.kingdom?.remoteName ?? "origin";
    const intervalSec = Math.max(2, Number(options.get("--interval") ?? "12") || 12);
    const watcher = startAutoSyncWatcher({
      repoRoot,
      relayUrl,
      integrationBranch: state.integrationBranch,
      remoteName,
      pollIntervalMs: intervalSec * 1000,
      onStatus: (status) => console.log(`[watch] status=${status}`),
      onSync: (res) => {
        if (res.updated || res.reason === "startup") {
          console.log(`[watch:${res.reason}] ${res.message}`);
        }
      },
    });
    console.log(
      `Watching ${state.integrationBranch} (${relayUrl ? `WS ${relayUrl}, ` : ""}poll fallback ${intervalSec}s). Press Ctrl+C to stop.`
    );
    const shutdown = () => {
      watcher.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await new Promise(() => {});
  }

  if (cmd === "next") {
    const state = initSynergyDir(repoRoot);
    if (!state.kingdom) {
      console.error("Not joined to a Kingdom yet. Run: synergy join <relay-url>");
      process.exit(1);
    }
    const client = new RelayClient(state.kingdom.relayUrl);
    const res = await client.nextTask(state.kingdom.teammateId);
    if (!res.available) {
      console.log(res.error);
      const localTask = Object.values(state.tasks).find(
        (t) => t.state === "QUEUED" || t.state === "UNASSIGNED"
      );
      if (localTask) {
        const wt = createTaskWorktree(repoRoot, localTask.taskId, state.integrationBranch);
        console.log(`[git-only fallback] Next local task: ${localTask.taskId} at ${wt.worktreePath}`);
      } else {
        console.log("No local tasks queued.");
      }
      return;
    }
    if (!res.ok || !res.data?.task) {
      console.log(res.error ?? "No task currently available from Kingdom.");
      return;
    }
    const task = res.data.task;
    for (const c of res.data.contracts) {
      state.contracts[c.contractId] = c;
      writeHybridContract(repoRoot, c);
    }
    const wt = createTaskWorktree(repoRoot, task.taskId, state.integrationBranch);
    task.checkpoint = {
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      lastCommit: task.checkpoint?.lastCommit ?? null,
      summary: task.checkpoint?.summary ?? "Pulled from Kingdom.",
      lastError: null,
      attempts: task.checkpoint?.attempts ?? 0,
      updatedAt: new Date().toISOString(),
    };
    state.tasks[task.taskId] = task;
    saveState(repoRoot, state);
    console.log(`Pulled task ${task.taskId}: ${task.title}`);
    console.log(`  Branch:   ${wt.branch}`);
    console.log(`  Worktree: ${wt.worktreePath}`);
    console.log(`  Owns:     ${task.ownershipGlobs.join(", ")}`);
    console.log(`  Verify:   ${task.verificationCmd}`);
    return;
  }

  if (cmd === "submit") {
    const taskId = positionals[1];
    if (!taskId) {
      console.error("Usage: synergy submit <task-id>");
      process.exit(1);
    }
    const state = loadState(repoRoot);
    const task = state.tasks[taskId];
    if (!task || !task.checkpoint) {
      console.error(`Task '${taskId}' not found or has no local worktree checkpoint.`);
      process.exit(1);
    }
    const changed = listChangedFiles(task.checkpoint.worktreePath, state.integrationBranch);
    const ownership = checkOwnershipDiff(changed, task.ownershipGlobs);
    if (!ownership.passed) {
      console.error(`Ownership gate FAILED: out-of-scope edits: ${ownership.violations.join(", ")}`);
      process.exit(1);
    }
    const commit = commitCheckpoint(task.checkpoint.worktreePath, `synergy: submit ${taskId}`);
    task.checkpoint.lastCommit = commit;
    task.state = "READY_TO_MERGE";
    const remoteName = state.kingdom?.remoteName ?? "origin";
    const pushRes = pushTaskBranch(repoRoot, task.checkpoint.branch, remoteName);
    console.log(pushRes.message);

    if (state.kingdom) {
      const client = new RelayClient(state.kingdom.relayUrl);
      const notify = await client.submitTask(taskId, {
        teammateId: state.kingdom.teammateId,
        branch: task.checkpoint.branch,
        commit,
        summary: task.checkpoint.summary,
      });
      console.log(notify.available ? `Notified Kingdom relay of ${taskId} submission.` : notify.error);
    }
    saveState(repoRoot, state);
    return;
  }

  if (cmd === "issue") {
    const title = positionals.slice(1).join(" ").trim();
    if (!title) {
      console.error(
        'Usage: synergy issue "<title>" [--files a,b] [--contract id] [--change "..."] [--breaking] [--tags a,b]'
      );
      process.exit(1);
    }
    const state = initSynergyDir(repoRoot);
    const draft = {
      author: state.kingdom?.teammateId ?? hostname(),
      title,
      description: options.get("--desc") ?? title,
      targetPaths: splitCsv(options.get("--files")),
      contractId: options.get("--contract"),
      proposedContractChanges: options.get("--change") ? [options.get("--change") as string] : [],
      breaking: flags.has("--breaking"),
      tags: splitCsv(options.get("--tags")),
      verificationCmd: options.get("--verify"),
    };
    const useSemantic = flags.has("--semantic");

    if (state.kingdom) {
      const client = new RelayClient(state.kingdom.relayUrl);
      const res = await client.createIssue({ ...draft, semantic: useSemantic });
      if (res.available && res.ok && res.data) {
        console.log(JSON.stringify(res.data.issue, null, 2));
        return;
      }
      if (!res.available) {
        console.log(res.error);
      } else {
        console.error(res.error);
        process.exit(1);
      }
    }

    const localKingdom: KingdomState = {
      version: "0.2",
      goal: state.lastPlan?.goal ?? "Local Synergy",
      integrationBranch: state.integrationBranch,
      teammates: {},
      contracts: state.contracts,
      ownershipLedger: state.ownershipLedger,
      tasks: state.tasks,
      issues: state.issues,
      updatedAt: new Date().toISOString(),
    };
    const issue = await createIssueProposalAsync(localKingdom, draft, {
      semanticChecker: useSemantic ? runAgySemanticConflictCheck : undefined,
    });
    state.issues = localKingdom.issues;
    saveState(repoRoot, state);
    console.log(JSON.stringify(issue, null, 2));
    return;
  }

  if (cmd === "resolve") {
    const issueId = positionals[1];
    const decision = flags.has("--approve")
      ? "APPROVE"
      : flags.has("--defer")
        ? "DEFER"
        : flags.has("--reject")
          ? "REJECT"
          : null;
    if (!issueId || !decision) {
      console.error(
        "Usage: synergy resolve <issue-id> --approve|--defer|--reject [--assign <id>|--auto] [--note \"...\"]"
      );
      process.exit(1);
    }
    const state = loadState(repoRoot);
    if (state.kingdom) {
      const client = new RelayClient(state.kingdom.relayUrl);
      const res = await client.resolveIssue(issueId, {
        decision,
        resolutionNote: options.get("--note"),
        assignTo: options.get("--assign"),
        autoAssign: flags.has("--auto"),
      });
      if (res.available) {
        console.log(res.data?.message ?? res.error ?? "Done.");
        if (!res.ok) process.exit(1);
        return;
      }
      console.log(res.error);
    }

    const localKingdom: KingdomState = {
      version: "0.2",
      goal: state.lastPlan?.goal ?? "Local Synergy",
      integrationBranch: state.integrationBranch,
      teammates: {},
      contracts: state.contracts,
      ownershipLedger: state.ownershipLedger,
      tasks: state.tasks,
      issues: state.issues,
      updatedAt: new Date().toISOString(),
    };
    const res = resolveIssue(localKingdom, issueId, {
      decision,
      resolutionNote: options.get("--note"),
      assignTo: options.get("--assign"),
      autoAssign: flags.has("--auto"),
      repoRoot,
    });
    state.contracts = localKingdom.contracts;
    state.ownershipLedger = localKingdom.ownershipLedger;
    state.tasks = localKingdom.tasks;
    state.issues = localKingdom.issues;
    saveState(repoRoot, state);
    console.log(res.message);
    if (!res.ok) process.exit(1);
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
    const adapters = new Map<string, SlotAdapter>();
    for (const slot of state.slots) {
      const adapter = createAdapterForSlot(slot);
      if (adapter) adapters.set(slot.slotId, adapter);
    }
    if (adapters.size === 0) {
      adapters.set("local-agy", new LocalAgyAdapter("local-agy"));
    }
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
