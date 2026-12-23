import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runNotesBenchmark } from "../src/benchmark.js";
import { applyPlanToState, executeQueue } from "../src/runner.js";
import {
  buildContainerRunArgs,
  ContainerSlotAdapter,
  extractAgyTokenUsage,
  MockSlotAdapter,
  parseWorkerStreamOutput,
  resolveGitWorktreeCommonDir,
  type SlotAdapter,
} from "../src/slot-manager.js";
import { initSynergyDir } from "../src/store.js";
import { createTaskWorktree } from "../src/worktree.js";

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "synergy-docker-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.email", "test@synergy.local");
  git("config", "user.name", "Synergy Test");
  mkdirSync(join(dir, "src", "a"), { recursive: true });
  mkdirSync(join(dir, "src", "b"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Concurrency test\n", "utf8");
  git("add", "-A");
  git("commit", "-m", "init");
  return dir;
}

test("ContainerSlotAdapter isolates homeDir & worktree and parses quota/tokens", async () => {
  const calls: Array<{ binary: string; args: string[] }> = [];
  const adapter = new ContainerSlotAdapter(
    "docker-b",
    {
      runtime: "docker",
      image: "ghcr.io/synergy/agy:latest",
      homeDir: "/srv/slots/slot-b/home",
      containerWorkdir: "/workspace",
      containerHome: "/home/synergy",
      network: "bridge",
      extraArgs: ["--cpus=2"],
      agyBinary: "agy",
    },
    async (binary, args) => {
      calls.push({ binary, args });
      if (args.includes("usage")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini",
                    buckets: [
                      { id: "gemini-5h", window: "5h", remaining_fraction: 0.72, reset_time: "2026-12-23T18:00:00Z" },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: "",
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          result: { summary: "Implemented module in container.", flags: [] },
          num_turns: 3,
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            thinking_tokens: 150,
            cache_read_tokens: 400,
            total_tokens: 1650,
          },
        }),
        stderr: "",
      };
    }
  );

  const builtArgs = buildContainerRunArgs(adapter.config, "docker-b", ["usage", "--json"], "/tmp/wt-1");
  assert.ok(builtArgs.includes("HOME=/home/synergy"));
  assert.ok(builtArgs.includes("/srv/slots/slot-b/home:/home/synergy:rw"));
  assert.ok(builtArgs.includes("/tmp/wt-1:/workspace:rw"));
  assert.ok(builtArgs.includes("--cpus=2"));

  const res = await adapter.runChunk({
    task: {
      taskId: "mod-a",
      goalId: "g1",
      title: "Module A",
      description: "Build A",
      source: "planned",
      modelTier: "balanced",
      effortLevel: "medium",
      contractRefs: [],
      tags: [],
      dependsOn: [],
      ownershipGlobs: ["src/a/**"],
      readOnlyPaths: ["."],
      acceptanceCriteria: [],
      verificationCmd: "true",
      state: "QUEUED",
      assignedSlotId: null,
      assignee: null,
      checkpoint: null,
      createdAt: new Date().toISOString(),
    },
    worktreePath: "/tmp/wt-1",
    prompt: "Build module A",
  });

  assert.equal(res.ok, true);
  assert.equal(res.summary, "Implemented module in container.");
  assert.equal(res.quotaBefore?.window5hRemainingPct, 72);
  assert.equal(res.tokens?.totalTokens, 1650);
  assert.equal(res.tokens?.numTurns, 3);
  assert.equal(calls.length, 3); // quota before + run + quota after
  assert.equal(calls[1].binary, "docker");

  const extracted = extractAgyTokenUsage('noise\n{"usage":{"total_tokens":50,"input_tokens":40,"output_tokens":10},"num_turns":1}\n');
  assert.equal(extracted?.totalTokens, 50);
});

test("stream-json parser extracts nested result.usage, structured_output, and step_update fallback", () => {
  const realStream = [
    JSON.stringify({ event: "init", conversation_id: "c1", init: { cwd: "/repo" } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        usage: { input_tokens: 12581, output_tokens: 59, thinking_tokens: 34, cache_read_tokens: 0, total_tokens: 12640 },
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "c1",
        status: "SUCCESS",
        response: '{"flags":[{"kind":"MISSING_DEPENDENCY_TASK","title":"Health route"}],"status":"COMPLETED","summary":"Implemented chunk"}\n',
        duration_seconds: 2.6,
        num_turns: 1,
        structured_output: {
          flags: [{ kind: "MISSING_DEPENDENCY_TASK", title: "Health route" }],
          status: "COMPLETED",
          summary: "Implemented chunk",
        },
        usage: { input_tokens: 12581, output_tokens: 59, thinking_tokens: 34, cache_read_tokens: 0, total_tokens: 12640 },
      },
    }),
  ].join("\n");

  const parsed = parseWorkerStreamOutput(realStream);
  assert.equal(parsed.summary, "Implemented chunk");
  assert.equal(parsed.flags.length, 1);
  assert.equal(parsed.flags[0].kind, "MISSING_DEPENDENCY_TASK");
  assert.equal(parsed.tokens?.totalTokens, 12640);
  assert.equal(parsed.tokens?.thinkingTokens, 34);
  assert.equal(parsed.tokens?.numTurns, 1);

  // Interrupted stream without final result event still aggregates step_update.usage.
  const partialStream = [
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 1, usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 } } }),
    JSON.stringify({ event: "step_update", step_update: { step_index: 2, usage: { input_tokens: 200, output_tokens: 10, total_tokens: 210 } } }),
  ].join("\n");
  const partialUsage = extractAgyTokenUsage(partialStream);
  assert.equal(partialUsage?.totalTokens, 350);
  assert.equal(partialUsage?.outputTokens, 50);
  assert.equal(partialUsage?.numTurns, 2);
});

test("executeQueue dispatches independent chunks concurrently across multiple healthy slots", async () => {
  const repoRoot = initTempGitRepo();
  try {
    const state = initSynergyDir(repoRoot);
    const now = new Date().toISOString();
    state.slots = [
      {
        slotId: "slot-1",
        displayName: "Slot 1",
        backendType: "mock",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: null,
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
      {
        slotId: "slot-2",
        displayName: "Slot 2",
        backendType: "mock",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: null,
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
    ];

    applyPlanToState(repoRoot, state, {
      goalId: "goal-par",
      goal: "Parallel test",
      topology: "PARALLEL",
      rationale: "Disjoint src/a and src/b",
      contracts: [],
      chunks: [
        {
          taskId: "chunk-a",
          goalId: "goal-par",
          title: "Chunk A",
          description: "Write a.txt",
          source: "planned",
          modelTier: "light",
          effortLevel: "low",
          contractRefs: [],
          tags: [],
          dependsOn: [],
          ownershipGlobs: ["src/a/**"],
          readOnlyPaths: ["."],
          acceptanceCriteria: [],
          verificationCmd: "test -f src/a/out.txt",
          state: "QUEUED",
          assignedSlotId: null,
          assignee: null,
          checkpoint: null,
          createdAt: now,
        },
        {
          taskId: "chunk-b",
          goalId: "goal-par",
          title: "Chunk B",
          description: "Write b.txt",
          source: "planned",
          modelTier: "light",
          effortLevel: "low",
          contractRefs: [],
          tags: [],
          dependsOn: [],
          ownershipGlobs: ["src/b/**"],
          readOnlyPaths: ["."],
          acceptanceCriteria: [],
          verificationCmd: "test -f src/b/out.txt",
          state: "QUEUED",
          assignedSlotId: null,
          assignee: null,
          checkpoint: null,
          createdAt: now,
        },
      ],
      createdAt: now,
    });

    let active = 0;
    let peak = 0;
    const makeAdapter = (slotId: string) =>
      new MockSlotAdapter({
        slotId,
        handler: async (req) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 40));
          const dir = req.task.taskId === "chunk-a" ? "src/a" : "src/b";
          mkdirSync(join(req.worktreePath, dir), { recursive: true });
          writeFileSync(join(req.worktreePath, dir, "out.txt"), "ok", "utf8");
          active -= 1;
          return { ok: true, summary: `done ${req.task.taskId}` };
        },
      });

    const adapters = new Map<string, SlotAdapter>([
      ["slot-1", makeAdapter("slot-1")],
      ["slot-2", makeAdapter("slot-2")],
    ]);

    const report = await executeQueue(repoRoot, state, adapters, { autoMerge: false, log: () => {} });
    assert.equal(report.completedTasks.length, 2);
    assert.equal(report.maxConcurrentRunning, 2);
    assert.equal(peak, 2);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("notes benchmark mock mode completes all 3 modes cleanly", async () => {
  const report = await runNotesBenchmark({ real: false, log: () => {} });
  assert.equal(report.modes.length, 3);
  assert.equal(report.modes.every((m) => m.ok), true);
  const parallel = report.modes.find((m) => m.mode === "parallel_contracted");
  assert.equal(parallel?.maxConcurrentRunning, 2);
});

test("buildContainerRunArgs mounts git worktree common dir and optional host agy binary (real docker check)", () => {
  const repoRoot = initTempGitRepo();
  const slotHome = mkdtempSync(join(tmpdir(), "synergy-slot-home-"));
  try {
    initSynergyDir(repoRoot);
    const { worktreePath } = createTaskWorktree(repoRoot, "wt-docker-test", "synergy/main");
    const commonDir = resolveGitWorktreeCommonDir(worktreePath);
    assert.equal(commonDir, join(repoRoot, ".git"));

    const args = buildContainerRunArgs(
      {
        runtime: "docker",
        image: "synergy-agy:local",
        homeDir: slotHome,
        containerWorkdir: "/workspace",
        containerHome: "/home/synergy",
        extraArgs: [],
        agyBinary: "agy",
        hostAgyPath: "/home/akshay/.local/bin/agy",
      },
      "slot-docker",
      ["--version"],
      worktreePath
    );

    assert.ok(args.includes(`${commonDir}:${commonDir}:rw`));
    assert.ok(args.includes("/home/akshay/.local/bin/agy:/usr/local/bin/agy:ro"));
    assert.ok(args.includes("/usr/local/bin/agy"));

    // Only execute real docker check when docker & synergy-agy:local exist locally.
    let hasImage = false;
    try {
      execFileSync("docker", ["image", "inspect", "synergy-agy:local"], { stdio: "ignore" });
      hasImage = true;
    } catch {
      hasImage = false;
    }
    if (hasImage) {
      const gitArgs = buildContainerRunArgs(
        {
          runtime: "docker",
          image: "synergy-agy:local",
          homeDir: slotHome,
          containerWorkdir: "/workspace",
          containerHome: "/home/synergy",
          extraArgs: [],
          agyBinary: "git",
        },
        "slot-docker",
        ["rev-parse", "--is-inside-work-tree"],
        worktreePath
      );
      const out = execFileSync("docker", gitArgs, { encoding: "utf8" }).trim();
      assert.equal(out, "true");
    }
  } finally {
    rmSync(slotHome, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  }
});
