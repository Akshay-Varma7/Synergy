import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyPlanToState, executeQueue } from "../src/runner.js";
import { MockSlotAdapter, type SlotAdapter } from "../src/slot-manager.js";
import { initSynergyDir } from "../src/store.js";
import { mergeTaskBranch } from "../src/worktree.js";

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "synergy-runner-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.email", "test@synergy.local");
  git("config", "user.name", "Synergy Test");
  mkdirSync(join(dir, "src", "server"), { recursive: true });
  mkdirSync(join(dir, "src", "client"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Temp Repo\n", "utf8");
  git("add", "-A");
  git("commit", "-m", "init");
  return dir;
}

test("runner checkpoints on exhaustion, fails over, spawns missing dep, and respects manual merge", async () => {
  const repoRoot = initTempGitRepo();
  try {
    const state = initSynergyDir(repoRoot);
    const now = new Date().toISOString();
    state.slots = [
      {
        slotId: "slot-a",
        displayName: "Slot A",
        backendType: "mock",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: {
          window5hRemainingPct: 65,
          windowWeeklyRemainingPct: 50,
          resetsAt: new Date(Date.now() + 20 * 60_000).toISOString(),
          confidence: "mock",
          capturedAt: now,
        },
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
      {
        slotId: "slot-b",
        displayName: "Slot B",
        backendType: "mock",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: {
          window5hRemainingPct: 80,
          windowWeeklyRemainingPct: 80,
          resetsAt: new Date(Date.now() + 10 * 3_600_000).toISOString(),
          confidence: "mock",
          capturedAt: now,
        },
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
    ];

    applyPlanToState(repoRoot, state, {
      goalId: "goal-test",
      goal: "Test failover + missing dependency queue",
      topology: "PARALLEL",
      rationale: "Separate server and client modules",
      contracts: [],
      chunks: [
        {
          taskId: "server",
          goalId: "goal-test",
          title: "Server",
          description: "Write server file",
          source: "planned",
          modelTier: "balanced",
          effortLevel: "medium",
          contractRefs: [],
          tags: [],
          dependsOn: [],
          ownershipGlobs: ["src/server/**"],
          readOnlyPaths: ["."],
          acceptanceCriteria: [],
          verificationCmd: "test -f src/server/index.ts",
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
            mkdirSync(join(req.worktreePath, "src/server"), { recursive: true });
            writeFileSync(join(req.worktreePath, "src/server/wip.txt"), "wip", "utf8");
            return { ok: false, exhausted: true, summary: "Hit quota limit", burn5hPct: 65 };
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
            if (req.task.taskId === "server") {
              // Confirm checkpoint WIP file survived failover!
              assert.equal(existsSync(join(req.worktreePath, "src/server/wip.txt")), true);
              writeFileSync(join(req.worktreePath, "src/server/index.ts"), "export const ok = true;\n", "utf8");
              return {
                ok: true,
                summary: "Finished server after failover",
                flags: [
                  {
                    kind: "MISSING_DEPENDENCY_TASK",
                    capabilityKey: "health-check",
                    title: "Add health check",
                    description: "No one owns /health yet",
                    suggestedGlobs: ["src/health/**"],
                    suggestedVerificationCmd: "test -f src/health/index.ts",
                  },
                ],
              };
            }
            mkdirSync(join(req.worktreePath, "src/health"), { recursive: true });
            writeFileSync(join(req.worktreePath, "src/health/index.ts"), "export const up = true;\n", "utf8");
            return { ok: true, summary: "Built missing health check dependency" };
          },
        }),
      ],
    ]);

    const report = await executeQueue(repoRoot, state, adapters, {
      autoMerge: false,
      log: () => {},
    });

    assert.equal(report.failovers, 1);
    assert.deepEqual(report.spawnedMissingDeps, ["dep-health-check"]);
    assert.equal(state.tasks["server"].state, "READY_TO_MERGE");
    assert.equal(state.tasks["dep-health-check"].state, "READY_TO_MERGE");
    assert.equal(state.mergeQueue.length, 2);
    assert.equal(state.mergeQueue.every((m) => m.status === "PENDING"), true);
    assert.equal(state.slots.find((s) => s.slotId === "slot-a")?.status, "EXHAUSTED");

    // Manual merge works cleanly into synergy/main.
    const merged = mergeTaskBranch(repoRoot, state.mergeQueue[0].branch, state.integrationBranch);
    assert.equal(merged.merged, true);
    assert.ok(merged.commit);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
