import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  bumpSemver,
  checkOwnershipDiff,
  classifyFileAccess,
  matchesAnyGlob,
  writeHybridContract,
} from "../src/contracts.js";
import { approveAmendment, processScopeFlag } from "../src/scope-flags.js";
import {
  looksLikeExhaustion,
  parseAgyUsageJson,
  selectBestSlot,
} from "../src/slot-manager.js";
import { createEmptyState } from "../src/store.js";
import type { ChunkTask, WorkerSlot } from "../src/schemas.js";

test("glob matching & 3-ring file access classification", () => {
  assert.equal(matchesAnyGlob("src/auth/routes.ts", ["src/auth/**"]), true);
  assert.equal(matchesAnyGlob("src/web/login.ts", ["src/auth/**"]), false);
  assert.equal(matchesAnyGlob("tests/a.test.ts", ["**/*.test.ts"]), true);

  assert.equal(
    classifyFileAccess("src/server/index.ts", ["src/server/**"], ["src/shared/**"]),
    "WRITE_OWNED"
  );
  assert.equal(
    classifyFileAccess("src/shared/types.ts", ["src/server/**"], ["src/shared/**"]),
    "READ_ONLY"
  );
  assert.equal(
    classifyFileAccess("src/client/app.ts", ["src/server/**"], ["src/shared/**"]),
    "OUT_OF_SCOPE"
  );

  const check = checkOwnershipDiff(
    ["src/server/api.ts", ".synergy/flags/a.json", "src/client/oops.ts"],
    ["src/server/**"]
  );
  assert.equal(check.passed, false);
  assert.deepEqual(check.allowedFiles, ["src/server/api.ts"]);
  assert.deepEqual(check.violations, ["src/client/oops.ts"]);
});

test("hybrid contract writes contract.json and CONTRACT.md", () => {
  const dir = mkdtempSync(join(tmpdir(), "synergy-contract-"));
  try {
    const { jsonPath, mdPath } = writeHybridContract(dir, {
      contractId: "auth-api",
      version: "1.0.0",
      status: "LOCKED",
      ownerTaskId: "task-auth",
      title: "Auth API",
      schemaPaths: [],
      ownershipGlobs: ["src/auth/**"],
      readOnlyRefs: [],
      interfaceSummary: ["POST /login -> { token }"],
      invariants: ["Expired tokens return 401"],
      verificationCmd: "npm test",
      consumers: ["task-web"],
    });
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as { version: string };
    const md = readFileSync(mdPath, "utf8");
    assert.equal(parsed.version, "1.0.0");
    assert.match(md, /auth-api@1\.0\.0/);
    assert.match(md, /Expired tokens return 401/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ScopeFlag: unowned claim auto-expands; overlapping claim escalates to amendment", () => {
  const state = createEmptyState();
  state.ownershipLedger.push({
    glob: "src/server/**",
    taskId: "task-server",
    source: "contract",
    grantedAt: new Date().toISOString(),
  });
  state.tasks["task-client"] = {
    taskId: "task-client",
    goalId: "g1",
    title: "Client",
    description: "Client task",
    source: "planned",
    modelTier: "balanced",
    effortLevel: "medium",
    contractRefs: [],
    tags: [],
    dependsOn: [],
    ownershipGlobs: ["src/client/**"],
    readOnlyPaths: ["."],
    acceptanceCriteria: [],
    verificationCmd: "true",
    state: "IN_PROGRESS",
    assignedSlotId: null,
    assignee: null,
    checkpoint: null,
    createdAt: new Date().toISOString(),
  };

  const unowned = processScopeFlag(state, "task-client", {
    kind: "CLAIM_UNOWNED_FILE",
    filePath: "src/config.ts",
    reason: "Add API base URL constant",
  });
  assert.equal(unowned.flag.status, "AUTO_EXPANDED");
  assert.ok(state.tasks["task-client"].ownershipGlobs.includes("src/config.ts"));

  const overlap = processScopeFlag(state, "task-client", {
    kind: "CLAIM_UNOWNED_FILE",
    filePath: "src/server/routes.ts",
    reason: "Want to add endpoint",
  });
  assert.equal(overlap.flag.kind, "AMENDMENT_REQUEST");
  assert.equal(overlap.flag.status, "PENDING");
  assert.equal(state.tasks["task-client"].state, "PAUSED_AMENDMENT");
});

test("ScopeFlag: MISSING_DEPENDENCY_TASK queues new work and deduplicates repeats", () => {
  const state = createEmptyState();
  const first = processScopeFlag(state, "task-client", {
    kind: "MISSING_DEPENDENCY_TASK",
    capabilityKey: "Password Reset Endpoint",
    title: "Add password reset endpoint",
    description: "No task is building password reset yet.",
    suggestedGlobs: ["src/auth/reset/**"],
  });
  assert.equal(first.flag.status, "QUEUED");
  assert.ok(first.spawnedTask);
  assert.equal(state.tasks[first.spawnedTask.taskId].state, "UNASSIGNED");

  const dup = processScopeFlag(state, "task-admin", {
    kind: "MISSING_DEPENDENCY_TASK",
    capabilityKey: "password-reset-endpoint",
    title: "Password reset",
    description: "Duplicate report",
    suggestedGlobs: ["src/auth/reset/**"],
  });
  assert.equal(dup.flag.status, "DUPLICATE");
  assert.equal(dup.spawnedTask, undefined);
});

test("approveAmendment bumps semver and unpauses task", () => {
  assert.equal(bumpSemver("1.2.0", false), "1.3.0");
  assert.equal(bumpSemver("1.2.0", true), "2.0.0");

  const state = createEmptyState();
  state.contracts["notes-api"] = {
    contractId: "notes-api",
    version: "1.0.0",
    status: "LOCKED",
    ownerTaskId: "server",
    title: "Notes API",
    schemaPaths: [],
    ownershipGlobs: ["src/server/**"],
    readOnlyRefs: [],
    interfaceSummary: ["GET /notes"],
    invariants: [],
    verificationCmd: "true",
    consumers: ["client"],
  };
  state.tasks["client"] = {
    taskId: "client",
    goalId: "g1",
    title: "Client",
    description: "Client",
    source: "planned",
    modelTier: "light",
    effortLevel: "low",
    contractRefs: ["notes-api@1.0.0"],
    tags: [],
    dependsOn: [],
    ownershipGlobs: ["src/client/**"],
    readOnlyPaths: ["."],
    acceptanceCriteria: [],
    verificationCmd: "true",
    state: "IN_PROGRESS",
    assignedSlotId: null,
    assignee: null,
    checkpoint: null,
    createdAt: new Date().toISOString(),
  };

  const { flag } = processScopeFlag(state, "client", {
    kind: "AMENDMENT_REQUEST",
    contractId: "notes-api",
    current: "Note { id, title }",
    needed: "Note { id, title, tags?: string[] }",
    breaking: false,
  });
  const approved = approveAmendment(state, flag.flagId);
  assert.equal(approved.approved, true);
  assert.equal(approved.newVersion, "1.1.0");
  assert.equal(state.contracts["notes-api"].status, "LOCKED");
});

test("slot scoring prioritizes expiring-soonest quota & detects exhaustion", () => {
  const nowMs = Date.now();
  const baseTask: ChunkTask = {
    taskId: "t1",
    goalId: "g1",
    title: "Task",
    description: "Task",
    source: "planned",
    modelTier: "balanced",
    effortLevel: "medium",
    contractRefs: [],
    tags: [],
    dependsOn: [],
    ownershipGlobs: ["src/**"],
    readOnlyPaths: [],
    acceptanceCriteria: [],
    verificationCmd: "true",
    state: "QUEUED",
    assignedSlotId: null,
    assignee: null,
    checkpoint: null,
    createdAt: new Date(nowMs).toISOString(),
  };

  const slots: WorkerSlot[] = [
    {
      slotId: "later-reset",
      displayName: "Later",
      backendType: "mock",
      supportedTiers: ["balanced"],
      status: "HEALTHY",
      quotaSnapshot: {
        window5hRemainingPct: 70,
        windowWeeklyRemainingPct: 70,
        resetsAt: new Date(nowMs + 20 * 3_600_000).toISOString(),
        confidence: "mock",
        capturedAt: new Date(nowMs).toISOString(),
      },
      maxConcurrency: 1,
      activeChunks: 0,
      recentFailureRate: 0,
    },
    {
      slotId: "soon-reset",
      displayName: "Soon",
      backendType: "mock",
      supportedTiers: ["balanced"],
      status: "HEALTHY",
      quotaSnapshot: {
        window5hRemainingPct: 70,
        windowWeeklyRemainingPct: 70,
        resetsAt: new Date(nowMs + 30 * 60_000).toISOString(),
        confidence: "mock",
        capturedAt: new Date(nowMs).toISOString(),
      },
      maxConcurrency: 1,
      activeChunks: 0,
      recentFailureRate: 0,
    },
  ];

  assert.equal(selectBestSlot(slots, baseTask, nowMs)?.slotId, "soon-reset");
  assert.equal(looksLikeExhaustion("Error 429: quota exceeded"), true);
  assert.equal(looksLikeExhaustion("SyntaxError: unexpected token"), false);

  const snap = parseAgyUsageJson(JSON.stringify({ sessionRemainingPct: 62, weeklyRemainingPct: 41 }));
  assert.equal(snap.confidence, "agy_usage_json");
  assert.equal(snap.window5hRemainingPct, 62);
  assert.equal(snap.windowWeeklyRemainingPct, 41);

  // Real `agy usage --json` envelope with command.data.groups[].buckets[]
  const realSnap = parseAgyUsageJson(
    JSON.stringify({
      status: "SUCCESS",
      response: "Gemini Models\tWeekly Limit Remaining\t97%\nGemini Models\tFive Hour Limit Remaining\t91%\n",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.9716730713844299,
                  reset_time: "2026-12-28T15:40:23Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.9109603762626648,
                  reset_time: "2026-12-22T16:44:47Z",
                },
              ],
            },
          ],
        },
      },
    })
  );
  assert.equal(realSnap.confidence, "agy_usage_json");
  assert.equal(realSnap.window5hRemainingPct, 91.1);
  assert.equal(realSnap.windowWeeklyRemainingPct, 97.17);
  assert.equal(realSnap.resetsAt, "2026-12-22T16:44:47Z");
});
