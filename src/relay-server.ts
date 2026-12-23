import express from "express";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { renderKingdomDashboardHtml } from "./dashboard.js";
import {
  createIssueProposalAsync,
  detectStaleness,
  resolveIssue,
  runAgySemanticConflictCheck,
  type SemanticConflictChecker,
} from "./kingdom.js";
import {
  ChunkTaskSchema,
  ContractManifestSchema,
  KingdomStateSchema,
  QuotaTierSchema,
  type KingdomState,
  type RelayEvent,
} from "./schemas.js";

export interface RelayServerOptions {
  port?: number;
  host?: string;
  dataDir: string;
  goal?: string;
  repoRoot?: string;
  idleMinutes?: number;
  staleMinutes?: number;
  semanticConflicts?: boolean;
  semanticChecker?: SemanticConflictChecker;
}

export interface RunningRelayServer {
  url: string;
  wsUrl: string;
  port: number;
  getState: () => KingdomState;
  close: () => Promise<void>;
}

function kingdomStateFile(dataDir: string): string {
  return join(dataDir, "kingdom.json");
}

function loadKingdomState(dataDir: string, goal: string): KingdomState {
  const file = kingdomStateFile(dataDir);
  if (!existsSync(file)) {
    return {
      version: "0.2",
      goal,
      integrationBranch: "synergy/main",
      teammates: {},
      contracts: {},
      ownershipLedger: [],
      tasks: {},
      issues: [],
      updatedAt: new Date().toISOString(),
    };
  }
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  return KingdomStateSchema.parse(raw);
}

function saveKingdomState(dataDir: string, state: KingdomState): void {
  const parsed = KingdomStateSchema.parse(state);
  const file = kingdomStateFile(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

/**
 * Start the lightweight Phase 2–3 Express + WebSocket Kingdom/Bridge relay.
 * Stores ZERO credentials — only tasks, contracts, issues, conflict reports, and coarse quota tiers.
 */
export async function startRelayServer(opts: RelayServerOptions): Promise<RunningRelayServer> {
  mkdirSync(opts.dataDir, { recursive: true });
  const state = loadKingdomState(opts.dataDir, opts.goal ?? "Hackathon Kingdom");
  saveKingdomState(opts.dataDir, state);

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  const httpServer: Server = createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  const broadcast = (event: RelayEvent): void => {
    const payload = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  };

  wss.on("connection", (ws) => {
    const hello: RelayEvent = {
      type: "hello",
      kingdomGoal: state.goal,
      timestamp: new Date().toISOString(),
    };
    ws.send(JSON.stringify(hello));
  });

  const dashboardHtml = renderKingdomDashboardHtml();
  const serveDashboard = (_req: express.Request, res: express.Response): void => {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:"
    );
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(dashboardHtml);
  };
  app.get("/", serveDashboard);
  app.get("/dashboard", serveDashboard);

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      version: state.version,
      goal: state.goal,
      teammates: Object.keys(state.teammates).length,
      tasks: Object.keys(state.tasks).length,
      issues: state.issues.length,
    });
  });

  app.get("/state", (_req, res) => {
    const alerts = detectStaleness(state, {
      idleMinutes: opts.idleMinutes,
      staleMinutes: opts.staleMinutes,
    });
    res.json({ state, alerts });
  });

  app.post("/join", (req, res) => {
    const body = req.body as Record<string, unknown>;
    const teammateId = String(body.teammateId ?? "").trim();
    if (!teammateId) {
      res.status(400).json({ error: "teammateId is required" });
      return;
    }
    const now = new Date().toISOString();
    const quotaTierParsed = QuotaTierSchema.safeParse(body.quotaTier ?? "UNKNOWN");
    const existing = state.teammates[teammateId];
    const teammate = {
      teammateId,
      displayName: String(body.displayName ?? existing?.displayName ?? teammateId),
      skills: Array.isArray(body.skills) ? body.skills.map(String) : (existing?.skills ?? []),
      activeTaskIds: existing?.activeTaskIds ?? [],
      activeContracts: existing?.activeContracts ?? [],
      quotaTier: quotaTierParsed.success ? quotaTierParsed.data : "UNKNOWN",
      resetsAt: typeof body.resetsAt === "string" ? body.resetsAt : null,
      lastActiveAt: existing?.lastActiveAt ?? now,
      lastHeartbeatAt: now,
    };
    state.teammates[teammateId] = teammate;
    state.updatedAt = now;
    saveKingdomState(opts.dataDir, state);
    broadcast({ type: "heartbeat", teammate, timestamp: now });
    res.json({ ok: true, teammate, kingdomGoal: state.goal });
  });

  app.post("/heartbeat", (req, res) => {
    const body = req.body as Record<string, unknown>;
    const teammateId = String(body.teammateId ?? "").trim();
    if (!teammateId || !state.teammates[teammateId]) {
      res.status(404).json({ error: "teammate not joined" });
      return;
    }
    const now = new Date().toISOString();
    const tm = state.teammates[teammateId];
    const quotaTierParsed = QuotaTierSchema.safeParse(body.quotaTier ?? tm.quotaTier);
    if (quotaTierParsed.success) tm.quotaTier = quotaTierParsed.data;
    if (typeof body.resetsAt === "string" || body.resetsAt === null) {
      tm.resetsAt = body.resetsAt as string | null;
    }
    tm.lastHeartbeatAt = now;
    state.updatedAt = now;
    saveKingdomState(opts.dataDir, state);
    broadcast({ type: "heartbeat", teammate: tm, timestamp: now });
    res.json({ ok: true, teammate: tm });
  });

  app.post("/tasks", (req, res) => {
    const body = req.body as { task?: unknown; contract?: unknown };
    const now = new Date().toISOString();

    if (body.contract) {
      const parsedContract = ContractManifestSchema.safeParse(body.contract);
      if (!parsedContract.success) {
        res.status(400).json({ error: parsedContract.error.message });
        return;
      }
      state.contracts[parsedContract.data.contractId] = parsedContract.data;
    }

    const parsedTask = ChunkTaskSchema.safeParse(body.task);
    if (!parsedTask.success) {
      res.status(400).json({ error: parsedTask.error.message });
      return;
    }
    const task = parsedTask.data;
    state.tasks[task.taskId] = task;
    for (const glob of task.ownershipGlobs) {
      state.ownershipLedger.push({
        glob,
        taskId: task.taskId,
        source: "contract",
        grantedAt: now,
      });
    }
    state.updatedAt = now;
    saveKingdomState(opts.dataDir, state);

    if (task.assignee) {
      broadcast({ type: "task_assigned", taskId: task.taskId, assignee: task.assignee, timestamp: now });
    } else {
      broadcast({ type: "task_updated", taskId: task.taskId, state: task.state, timestamp: now });
    }
    res.status(201).json({ ok: true, task });
  });

  app.post("/tasks/next", (req, res) => {
    const body = req.body as Record<string, unknown>;
    const teammateId = String(body.teammateId ?? "").trim();
    if (!teammateId) {
      res.status(400).json({ error: "teammateId is required" });
      return;
    }
    const now = new Date().toISOString();
    const tasks = Object.values(state.tasks);

    // Prefer already assigned task first; otherwise claim an UNASSIGNED backlog task.
    let task = tasks.find(
      (t) =>
        t.assignee === teammateId &&
        (t.state === "QUEUED" || t.state === "IN_PROGRESS" || t.state === "UNASSIGNED")
    );
    if (!task) {
      task = tasks.find((t) => t.state === "UNASSIGNED" || (t.state === "QUEUED" && !t.assignee));
      if (task) {
        task.assignee = teammateId;
        task.state = "IN_PROGRESS";
      }
    } else if (task.state === "QUEUED" || task.state === "UNASSIGNED") {
      task.state = "IN_PROGRESS";
    }

    if (!task) {
      res.json({ ok: true, task: null, contracts: [] });
      return;
    }

    const tm = state.teammates[teammateId];
    if (tm) {
      if (!tm.activeTaskIds.includes(task.taskId)) tm.activeTaskIds.push(task.taskId);
      for (const ref of task.contractRefs) {
        const cid = ref.split("@")[0];
        if (!tm.activeContracts.includes(cid)) tm.activeContracts.push(cid);
      }
      tm.lastActiveAt = now;
      tm.lastHeartbeatAt = now;
    }

    const contracts = task.contractRefs
      .map((ref) => ref.split("@")[0])
      .map((cid) => state.contracts[cid])
      .filter(Boolean);

    state.updatedAt = now;
    saveKingdomState(opts.dataDir, state);
    broadcast({ type: "task_assigned", taskId: task.taskId, assignee: teammateId, timestamp: now });
    res.json({ ok: true, task, contracts });
  });

  app.post("/tasks/:taskId/submit", (req, res) => {
    const taskId = req.params.taskId;
    const task = state.tasks[taskId];
    if (!task) {
      res.status(404).json({ error: `Task '${taskId}' not found.` });
      return;
    }
    const body = req.body as Record<string, unknown>;
    const now = new Date().toISOString();
    const author = String(body.teammateId ?? task.assignee ?? "unknown");
    const branch = typeof body.branch === "string" ? body.branch : undefined;
    const commit = typeof body.commit === "string" ? body.commit : null;

    task.state = "READY_TO_MERGE";
    if (branch) {
      task.checkpoint = {
        branch,
        worktreePath: "",
        lastCommit: commit,
        summary: String(body.summary ?? "Submitted verified chunk."),
        lastError: null,
        attempts: (task.checkpoint?.attempts ?? 0) + 1,
        updatedAt: now,
      };
    }

    const tm = state.teammates[author];
    if (tm) {
      tm.activeTaskIds = tm.activeTaskIds.filter((id) => id !== taskId);
      tm.lastActiveAt = now;
      tm.lastHeartbeatAt = now;
    }

    state.updatedAt = now;
    saveKingdomState(opts.dataDir, state);
    broadcast({ type: "task_updated", taskId, state: task.state, timestamp: now });
    if (branch) {
      broadcast({ type: "sync_push", branch, author, timestamp: now });
    }
    res.json({ ok: true, task });
  });

  app.get("/issues", (_req, res) => {
    res.json({ issues: state.issues });
  });

  app.post("/issues", async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const title = String(body.title ?? "").trim();
    if (!title) {
      res.status(400).json({ error: "title is required" });
      return;
    }
    const useSemantic = Boolean(opts.semanticChecker || opts.semanticConflicts || body.semantic === true);
    const checker = useSemantic
      ? (opts.semanticChecker ?? runAgySemanticConflictCheck)
      : undefined;
    const issue = await createIssueProposalAsync(
      state,
      {
        author: String(body.author ?? "anonymous"),
        title,
        description: String(body.description ?? title),
        targetPaths: Array.isArray(body.targetPaths) ? body.targetPaths.map(String) : [],
        contractId: typeof body.contractId === "string" ? body.contractId : undefined,
        proposedContractChanges: Array.isArray(body.proposedContractChanges)
          ? body.proposedContractChanges.map(String)
          : [],
        breaking: Boolean(body.breaking),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
        verificationCmd: typeof body.verificationCmd === "string" ? body.verificationCmd : undefined,
      },
      { semanticChecker: checker }
    );
    saveKingdomState(opts.dataDir, state);
    broadcast({ type: "issue_created", issue, timestamp: issue.createdAt });
    res.status(201).json({ ok: true, issue });
  });

  app.post("/issues/:issueId/resolve", (req, res) => {
    const body = req.body as Record<string, unknown>;
    const decision = String(body.decision ?? "").toUpperCase();
    if (decision !== "APPROVE" && decision !== "DEFER" && decision !== "REJECT") {
      res.status(400).json({ error: "decision must be APPROVE | DEFER | REJECT" });
      return;
    }
    const now = new Date().toISOString();
    const result = resolveIssue(
      state,
      req.params.issueId,
      {
        decision,
        resolutionNote: typeof body.resolutionNote === "string" ? body.resolutionNote : undefined,
        assignTo: typeof body.assignTo === "string" ? body.assignTo : undefined,
        autoAssign: Boolean(body.autoAssign),
        repoRoot: opts.repoRoot,
      },
      now
    );
    if (!result.ok || !result.issue) {
      res.status(400).json(result);
      return;
    }
    saveKingdomState(opts.dataDir, state);
    if (result.bumpedContract) {
      broadcast({
        type: "contract_bumped",
        contractId: result.bumpedContract.contractId,
        version: result.bumpedContract.version,
        timestamp: now,
      });
    }
    broadcast({ type: "issue_resolved", issue: result.issue, timestamp: now });
    if (result.spawnedTask?.assignee) {
      broadcast({
        type: "task_assigned",
        taskId: result.spawnedTask.taskId,
        assignee: result.spawnedTask.assignee,
        timestamp: now,
      });
    }
    res.json(result);
  });

  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 4177;

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(requestedPort, host, () => resolve());
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    url: `http://${displayHost}:${actualPort}`,
    wsUrl: `ws://${displayHost}:${actualPort}/ws`,
    port: actualPort,
    getState: () => state,
    close: async () => {
      for (const client of wss.clients) {
        client.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
