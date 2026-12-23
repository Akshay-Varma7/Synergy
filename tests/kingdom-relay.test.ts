import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  autoAssignTeammate,
  createIssueProposalAsync,
  detectIssueConflicts,
  detectStaleness,
  mergeConflictReports,
  toQuotaTier,
} from "../src/kingdom.js";
import { RelayClient } from "../src/relay-client.js";
import { startRelayServer } from "../src/relay-server.js";
import type { ContractManifest, KingdomState, TeammatePresence } from "../src/schemas.js";
import { pushTaskBranch, startAutoSyncWatcher, syncIntegrationBranch } from "../src/sync.js";

test("Conflict Detector flags overlapping paths and breaking contract changes (0 tokens)", () => {
  const contract: ContractManifest = {
    contractId: "auth-api",
    version: "1.2.0",
    status: "LOCKED",
    ownerTaskId: "task-auth-backend",
    title: "Auth API",
    schemaPaths: [],
    ownershipGlobs: ["src/auth/**"],
    readOnlyRefs: [],
    interfaceSummary: ["POST /login -> { token }"],
    invariants: [],
    verificationCmd: "npm test",
    consumers: ["task-web-login"],
  };

  const report = detectIssueConflicts(
    {
      contracts: { "auth-api": contract },
      ownershipLedger: [
        { glob: "src/auth/**", taskId: "task-auth-backend", source: "contract", grantedAt: new Date().toISOString() },
      ],
      tasks: {},
    },
    {
      author: "teammate-3",
      title: "Replace password login with OAuth only",
      description: "Remove POST /login",
      targetPaths: ["src/auth/routes.ts"],
      contractId: "auth-api",
      proposedContractChanges: ["Remove POST /login"],
      breaking: true,
    }
  );

  assert.equal(report.severity, "CONTRACT_BREAKING");
  assert.deepEqual(report.overlappingPaths, ["src/auth/routes.ts"]);
  assert.ok(report.affectedTasks.includes("task-auth-backend"));
  assert.ok(report.affectedTasks.includes("task-web-login"));
  assert.ok(report.suggestedResolutions.some((r) => r.includes("1.3.0")));

  const clean = detectIssueConflicts(
    { contracts: { "auth-api": contract }, ownershipLedger: [], tasks: {} },
    { author: "t2", title: "Add footer credits", description: "UI polish", targetPaths: ["src/footer/**"] }
  );
  assert.equal(clean.severity, "NONE");
});

test("autoAssignTeammate prioritizes idle teammates with skill fit & quota headroom, and respects privacy", () => {
  assert.equal(toQuotaTier({ window5hRemainingPct: 85, windowWeeklyRemainingPct: 80, resetsAt: null, confidence: "agy_usage_json", capturedAt: "" }), "HIGH");
  assert.equal(toQuotaTier({ window5hRemainingPct: 1, windowWeeklyRemainingPct: 50, resetsAt: null, confidence: "agy_usage_json", capturedAt: "" }), "EXHAUSTED");

  const now = Date.now();
  const teammates: TeammatePresence[] = [
    {
      teammateId: "busy-dev",
      displayName: "Busy Dev",
      skills: ["backend"],
      activeTaskIds: ["t1", "t2"],
      activeContracts: ["notes-api"],
      quotaTier: "LOW",
      resetsAt: null,
      lastActiveAt: new Date(now).toISOString(),
      lastHeartbeatAt: new Date(now).toISOString(),
    },
    {
      teammateId: "idle-dev",
      displayName: "Idle Dev",
      skills: ["backend"],
      activeTaskIds: [],
      activeContracts: [],
      quotaTier: "HIGH",
      resetsAt: null,
      lastActiveAt: new Date(now - 45 * 60_000).toISOString(),
      lastHeartbeatAt: new Date(now).toISOString(),
    },
    {
      teammateId: "exhausted-dev",
      displayName: "Exhausted Dev",
      skills: ["backend"],
      activeTaskIds: [],
      activeContracts: [],
      quotaTier: "EXHAUSTED",
      resetsAt: null,
      lastActiveAt: new Date(now - 60 * 60_000).toISOString(),
      lastHeartbeatAt: new Date(now).toISOString(),
    },
  ];

  const picked = autoAssignTeammate(teammates, { tags: ["backend"], contractRefs: [] }, now);
  assert.equal(picked?.teammateId, "idle-dev");

  const kingdomState: KingdomState = {
    version: "0.2",
    goal: "Hackathon",
    integrationBranch: "synergy/main",
    teammates: Object.fromEntries(teammates.map((t) => [t.teammateId, t])),
    contracts: {},
    ownershipLedger: [],
    tasks: {},
    issues: [],
    updatedAt: new Date(now).toISOString(),
  };
  const alerts = detectStaleness(kingdomState, { idleMinutes: 10, staleMinutes: 20, nowMs: now });
  assert.ok(alerts.some((a) => a.kind === "UNUSED_QUOTA" && a.targetId === "idle-dev"));
});

test("Express + WS relay handles join, issue conflict, auto-assign, WS broadcast, next/submit, and graceful offline fallback", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "synergy-relay-"));
  const server = await startRelayServer({ port: 0, dataDir, goal: "Hackathon MVP" });

  const events: Array<{ type: string }> = [];
  const ws = new WebSocket(server.wsUrl);
  ws.on("message", (raw) => {
    events.push(JSON.parse(raw.toString()) as { type: string });
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  try {
    const dashRes = await fetch(`${server.url}/`);
    assert.equal(dashRes.status, 200);
    assert.ok(dashRes.headers.get("content-type")?.includes("text/html"));
    assert.ok(dashRes.headers.get("content-security-policy")?.includes("connect-src"));
    const html = await dashRes.text();
    assert.ok(html.includes("Synergy Kingdom"));
    assert.ok(html.includes("/issues/"));
    assert.ok(html.includes("/ws"));

    const client = new RelayClient(server.url);
    const joinRes = await client.join({
      teammateId: "alice",
      displayName: "Alice",
      skills: ["backend"],
      quotaTier: "HIGH",
    });
    assert.equal(joinRes.ok, true);

    const issueRes = await client.createIssue({
      author: "bob",
      title: "Add health endpoint",
      description: "GET /health -> { ok: true }",
      targetPaths: ["src/health/**"],
      tags: ["backend"],
    });
    assert.equal(issueRes.ok, true);
    const issueId = issueRes.data!.issue.issueId;
    assert.equal(issueRes.data!.issue.conflictReport.severity, "NONE");

    const resolved = await client.resolveIssue(issueId, {
      decision: "APPROVE",
      autoAssign: true,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.data?.issue.assignedTo, "alice");
    const taskId = resolved.data!.spawnedTask!.taskId;

    const next = await client.nextTask("alice");
    assert.equal(next.ok, true);
    assert.equal(next.data?.task?.taskId, taskId);

    const submit = await client.submitTask(taskId, {
      teammateId: "alice",
      branch: `synergy/task-${taskId}`,
      commit: "abc1234",
      summary: "Done",
    });
    assert.equal(submit.ok, true);
    assert.equal(submit.data?.task.state, "READY_TO_MERGE");

    // Confirm real-time WS events arrived cleanly.
    await new Promise((r) => setTimeout(r, 50));
    const types = new Set(events.map((e) => e.type));
    assert.ok(types.has("hello"));
    assert.ok(types.has("issue_created"));
    assert.ok(types.has("issue_resolved"));
    assert.ok(types.has("task_assigned"));
    assert.ok(types.has("sync_push"));
  } finally {
    ws.close();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }

  // Graceful Git-only fallback when relay is stopped.
  const offlineClient = new RelayClient(server.url, 500);
  const offlineRes = await offlineClient.nextTask("alice");
  assert.equal(offlineRes.available, false);
  assert.equal(offlineRes.ok, false);
});

test("host-agnostic git sync pushes task branch and fast-forwards synergy/main via bare remote", () => {
  const root = mkdtempSync(join(tmpdir(), "synergy-sync-"));
  const bare = join(root, "remote.git");
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");

  try {
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, repoA], { stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "a@synergy.local"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "A"], { cwd: repoA, stdio: "ignore" });
    writeFileSync(join(repoA, "README.md"), "# Sync test\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "synergy/main"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "synergy/main"], { cwd: repoA, stdio: "ignore" });

    execFileSync("git", ["clone", bare, repoB], { stdio: "ignore" });
    execFileSync("git", ["checkout", "synergy/main"], { cwd: repoB, stdio: "ignore" });

    // A pushes a new commit onto synergy/main and a task branch.
    writeFileSync(join(repoA, "hello.txt"), "hello", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: hello"], { cwd: repoA, stdio: "ignore" });
    const pushRes = pushTaskBranch(repoA, "synergy/main", "origin");
    assert.equal(pushRes.pushed, true);

    // B fast-forwards synergy/main cleanly even while checked out on it.
    const syncRes = syncIntegrationBranch(repoB, "synergy/main", "origin");
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.updated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Layer 2 semantic conflict detector upgrades clean Layer 1 to GOAL_CONFLICT and skips when Layer 1 is CONTRACT_BREAKING", async () => {
  const state: KingdomState = {
    version: "0.2",
    goal: "Keep REST API stateless with zero server sessions",
    integrationBranch: "synergy/main",
    teammates: {},
    contracts: {
      "auth-api": {
        contractId: "auth-api",
        version: "1.0.0",
        status: "LOCKED",
        ownerTaskId: "task-auth",
        title: "Stateless JWT Auth",
        schemaPaths: [],
        ownershipGlobs: ["src/auth/**"],
        readOnlyRefs: [],
        interfaceSummary: ["Bearer JWT"],
        invariants: ["No server-side sessions"],
        verificationCmd: "npm test",
        consumers: [],
      },
    },
    ownershipLedger: [],
    tasks: {},
    issues: [],
    updatedAt: new Date().toISOString(),
  };

  let semanticCalls = 0;
  const semanticChecker = async () => {
    semanticCalls += 1;
    return {
      hasConflict: true,
      severity: "GOAL_CONFLICT" as const,
      summary: "Conflicts with stateless JWT invariant by proposing cookie sessions.",
      affectedTasks: ["task-auth"],
      suggestedResolutions: ["Store refresh tokens in HttpOnly cookie only if architecture decision changes."],
    };
  };

  // Disjoint path passes Layer 1 (NONE), so Layer 2 runs and flags GOAL_CONFLICT.
  const issue = await createIssueProposalAsync(
    state,
    {
      author: "dev-2",
      title: "Add Redis server sessions",
      description: "Store logged-in user objects in Redis session store.",
      targetPaths: ["src/sessions/**"],
    },
    { semanticChecker }
  );
  assert.equal(semanticCalls, 1);
  assert.equal(issue.conflictReport.severity, "GOAL_CONFLICT");
  assert.ok(issue.conflictReport.affectedTasks.includes("task-auth"));
  assert.ok(issue.conflictReport.summary.includes("stateless JWT"));

  // Hard breaking change caught by Layer 1 skips Layer 2 to avoid burning tokens.
  const breaking = await createIssueProposalAsync(
    state,
    {
      author: "dev-3",
      title: "Drop JWT header auth",
      description: "Remove Bearer token support",
      targetPaths: ["src/auth/jwt.ts"],
      contractId: "auth-api",
      proposedContractChanges: ["Remove Authorization header"],
      breaking: true,
    },
    { semanticChecker }
  );
  assert.equal(semanticCalls, 1);
  assert.equal(breaking.conflictReport.severity, "CONTRACT_BREAKING");

  // mergeConflictReports never downgrades severity.
  const merged = mergeConflictReports(breaking.conflictReport, {
    hasConflict: false,
    severity: "NONE",
    summary: "looks fine",
    affectedTasks: [],
    suggestedResolutions: [],
  });
  assert.equal(merged.severity, "CONTRACT_BREAKING");
});

test("WS auto-sync watcher fast-forwards synergy/main on sync_push and falls back to polling when relay drops", async () => {
  const root = mkdtempSync(join(tmpdir(), "synergy-watch-"));
  const bare = join(root, "remote.git");
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  const dataDir = join(root, "relay");
  const server = await startRelayServer({ port: 0, dataDir, goal: "Watch test" });

  try {
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
    execFileSync("git", ["clone", bare, repoA], { stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "a@synergy.local"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "A"], { cwd: repoA, stdio: "ignore" });
    writeFileSync(join(repoA, "README.md"), "# Watch\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["checkout", "-b", "synergy/main"], { cwd: repoA, stdio: "ignore" });
    execFileSync("git", ["push", "-u", "origin", "synergy/main"], { cwd: repoA, stdio: "ignore" });

    execFileSync("git", ["clone", bare, repoB], { stdio: "ignore" });
    execFileSync("git", ["checkout", "synergy/main"], { cwd: repoB, stdio: "ignore" });

    const statuses: string[] = [];
    const syncs: Array<{ updated: boolean; reason: string }> = [];
    let resolveConnected!: () => void;
    const connected = new Promise<void>((r) => (resolveConnected = r));
    let resolveWsUpdated!: () => void;
    const wsUpdated = new Promise<void>((r) => (resolveWsUpdated = r));
    let resolvePollUpdated!: () => void;
    const pollUpdated = new Promise<void>((r) => (resolvePollUpdated = r));

    const watcher = startAutoSyncWatcher({
      repoRoot: repoB,
      relayUrl: server.url,
      integrationBranch: "synergy/main",
      remoteName: "origin",
      pollIntervalMs: 120,
      debounceMs: 30,
      onStatus: (s) => {
        statuses.push(s);
        if (s === "ws_connected") resolveConnected();
      },
      onSync: (res) => {
        syncs.push({ updated: res.updated, reason: res.reason });
        if (res.updated && res.reason === "ws:sync_push") resolveWsUpdated();
        if (res.updated && res.reason === "poll") resolvePollUpdated();
      },
    });

    try {
      await connected;

      // Seed a task on relay so submit broadcasts sync_push over WS.
      await fetch(`${server.url}/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: {
            taskId: "t-ws",
            goalId: "g1",
            title: "WS push",
            description: "test",
            source: "planned",
            modelTier: "light",
            effortLevel: "low",
            contractRefs: [],
            tags: [],
            dependsOn: [],
            ownershipGlobs: ["**/*"],
            readOnlyPaths: [],
            acceptanceCriteria: [],
            verificationCmd: "true",
            state: "IN_PROGRESS",
            assignedSlotId: null,
            assignee: "alice",
            checkpoint: null,
            createdAt: new Date().toISOString(),
          },
        }),
      });

      writeFileSync(join(repoA, "ws.txt"), "from ws", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: repoA, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat: ws"], { cwd: repoA, stdio: "ignore" });
      assert.equal(pushTaskBranch(repoA, "synergy/main", "origin").pushed, true);

      const client = new RelayClient(server.url);
      await client.submitTask("t-ws", { teammateId: "alice", branch: "synergy/main", summary: "pushed" });
      await wsUpdated;

      // Close relay and verify automatic fallback polling picks up the next commit.
      await server.close();
      writeFileSync(join(repoA, "poll.txt"), "from poll", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: repoA, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "feat: poll"], { cwd: repoA, stdio: "ignore" });
      assert.equal(pushTaskBranch(repoA, "synergy/main", "origin").pushed, true);
      await pollUpdated;

      assert.ok(statuses.includes("ws_connected"));
      assert.ok(statuses.includes("polling"));
      assert.ok(syncs.some((s) => s.reason === "ws:sync_push" && s.updated));
      assert.ok(syncs.some((s) => s.reason === "poll" && s.updated));
    } finally {
      watcher.close();
    }
  } finally {
    await server.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
