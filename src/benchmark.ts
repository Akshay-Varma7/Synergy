import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPlanToState, executeQueue, summarizeTokenBurn } from "./runner.js";
import type { ContractManifest, ExecutionPlan, TokenUsage } from "./schemas.js";
import {
  computeQuotaDeltaPct,
  extractAgyTokenUsage,
  LocalAgyAdapter,
  MockSlotAdapter,
  type SlotAdapter,
} from "./slot-manager.js";
import { initSynergyDir } from "./store.js";

export interface BenchmarkModeResult {
  mode: "monolithic" | "serial_chunked" | "parallel_contracted";
  ok: boolean;
  durationMs: number;
  window5hDeltaPct: number | null;
  tokens: TokenUsage | null;
  maxConcurrentRunning: number;
  failovers: number;
  note: string;
}

export interface BenchmarkReport {
  real: boolean;
  modes: BenchmarkModeResult[];
}

function seedNotesRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `synergy-bench-${prefix}-`));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.email", "bench@synergy.local");
  git("config", "user.name", "Synergy Bench");

  mkdirSync(join(dir, "src", "shared"), { recursive: true });
  mkdirSync(join(dir, "src", "server"), { recursive: true });
  mkdirSync(join(dir, "src", "client"), { recursive: true });

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "notes-bench", type: "module", private: true }, null, 2) + "\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "README.md"),
    "# Notes Demo Benchmark\nModules: src/shared/note.js, src/server/api.js, src/client/app.js\n",
    "utf8"
  );

  git("add", "-A");
  git("commit", "-m", "seed notes demo");
  return dir;
}

function buildNotesContract(ownerTaskId: string): ContractManifest {
  return {
    contractId: "notes-api",
    version: "1.0.0",
    status: "LOCKED",
    ownerTaskId,
    title: "Notes Module Contract",
    schemaPaths: [],
    ownershipGlobs: ["src/shared/**"],
    readOnlyRefs: [],
    interfaceSummary: [
      "src/shared/note.js exports createNote(id, title) -> { id, title } (throws if title empty)",
      "src/server/api.js exports createServer() -> { list(), add(title), remove(id) } using createNote",
      "src/client/app.js exports formatNotesList(notes) -> string",
    ],
    invariants: [
      "Empty or whitespace-only title throws an Error",
      "remove(id) returns true if deleted, false if not found",
    ],
    verificationCmd: "node --input-type=module -e \"import('./src/shared/note.js').then(m=>{const n=m.createNote('1','hi'); if(n.title!=='hi') process.exit(1);})\"",
    consumers: ["server-api", "client-app"],
  };
}

function buildNotesPlan(topology: "SERIAL" | "PARALLEL"): ExecutionPlan {
  const now = new Date().toISOString();
  const isSerial = topology === "SERIAL";
  return {
    goalId: `bench-${topology.toLowerCase()}`,
    goal: "Build 3-module Notes demo (shared, server, client) in plain ESM JS",
    topology,
    rationale: isSerial
      ? "Single sequential slot executing 3 bounded chunks in fresh sessions."
      : "Shared contract locked first, then disjoint server and client chunks run in parallel.",
    contracts: [buildNotesContract("shared-note")],
    chunks: [
      {
        taskId: "shared-note",
        goalId: `bench-${topology.toLowerCase()}`,
        title: "Create shared Note helper",
        description:
          "Create src/shared/note.js exporting createNote(id, title) returning { id, title } and throwing Error if title is empty/whitespace. Use plain ESM JavaScript only.",
        source: "planned",
        modelTier: "light",
        effortLevel: "low",
        contractRefs: ["notes-api@1.0.0"],
        tags: ["shared"],
        dependsOn: [],
        ownershipGlobs: ["src/shared/**"],
        readOnlyPaths: ["README.md"],
        acceptanceCriteria: ["createNote('1','hi') returns {id:'1',title:'hi'}", "empty title throws"],
        verificationCmd:
          "node --input-type=module -e \"import('./src/shared/note.js').then(m=>{const n=m.createNote('1','hi'); if(n.title!=='hi') process.exit(1);})\"",
        state: "QUEUED",
        assignedSlotId: null,
        assignee: null,
        checkpoint: null,
        createdAt: now,
      },
      {
        taskId: "server-api",
        goalId: `bench-${topology.toLowerCase()}`,
        title: "Create Notes in-memory server API",
        description:
          "Create src/server/api.js exporting createServer() returning { list(), add(title), remove(id) }. Import createNote from '../shared/note.js'. Use plain ESM JavaScript only.",
        source: "planned",
        modelTier: "light",
        effortLevel: "low",
        contractRefs: ["notes-api@1.0.0"],
        tags: ["backend"],
        dependsOn: ["shared-note"],
        ownershipGlobs: ["src/server/**"],
        readOnlyPaths: ["src/shared/**"],
        acceptanceCriteria: ["add/list/remove work in memory"],
        verificationCmd: "test -f src/server/api.js",
        state: "QUEUED",
        assignedSlotId: null,
        assignee: null,
        checkpoint: null,
        createdAt: now,
      },
      {
        taskId: "client-app",
        goalId: `bench-${topology.toLowerCase()}`,
        title: "Create Notes client formatter",
        description:
          "Create src/client/app.js exporting formatNotesList(notes) returning a newline-separated string of `- <title>` entries (or '(empty)' if none). Use plain ESM JavaScript only.",
        source: "planned",
        modelTier: "light",
        effortLevel: "low",
        contractRefs: ["notes-api@1.0.0"],
        tags: ["frontend"],
        dependsOn: isSerial ? ["server-api"] : ["shared-note"],
        ownershipGlobs: ["src/client/**"],
        readOnlyPaths: ["src/shared/**"],
        acceptanceCriteria: ["formatNotesList formats titles cleanly"],
        verificationCmd:
          "node --input-type=module -e \"import('./src/client/app.js').then(m=>{if(!m.formatNotesList([{id:'1',title:'a'}]).includes('a')) process.exit(1);})\"",
        state: "QUEUED",
        assignedSlotId: null,
        assignee: null,
        checkpoint: null,
        createdAt: now,
      },
    ],
    createdAt: now,
  };
}

function runMonolithicAgy(repoRoot: string): Promise<{ ok: boolean; stdout: string; stderr: string; durationMs: number }> {
  const prompt = [
    "Create three small plain ESM JavaScript files in this repo:",
    "1. src/shared/note.js exporting createNote(id, title) returning { id, title } and throwing Error if title is empty/whitespace.",
    "2. src/server/api.js exporting createServer() returning { list(), add(title), remove(id) } importing createNote from '../shared/note.js'.",
    "3. src/client/app.js exporting formatNotesList(notes) returning newline-separated `- <title>` entries (or '(empty)').",
    "Keep it minimal. Do not add extra dependencies.",
  ].join("\n");

  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(
      "agy",
      ["-p", prompt, "--output-format", "json", "--effort", "low", "--mode", "auto", "--sandbox"],
      { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 180_000);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr, durationMs: Date.now() - start });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: String(err), durationMs: Date.now() - start });
    });
  });
}

function makeMockNotesHandler(slotId: string, delayMs: number): MockSlotAdapter {
  return new MockSlotAdapter({
    slotId,
    remaining5hPct: 90,
    handler: async (req) => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (req.task.taskId === "shared-note") {
        mkdirSync(join(req.worktreePath, "src/shared"), { recursive: true });
        writeFileSync(
          join(req.worktreePath, "src/shared/note.js"),
          "export function createNote(id, title){ if(!String(title||'').trim()) throw new Error('empty'); return { id, title }; }\n",
          "utf8"
        );
      } else if (req.task.taskId === "server-api") {
        mkdirSync(join(req.worktreePath, "src/server"), { recursive: true });
        writeFileSync(
          join(req.worktreePath, "src/server/api.js"),
          "import { createNote } from '../shared/note.js';\nexport function createServer(){ const db=[]; return { list:()=>[...db], add:(t)=>{ const n=createNote(String(db.length+1),t); db.push(n); return n; }, remove:(id)=>{ const i=db.findIndex(x=>x.id===id); if(i<0) return false; db.splice(i,1); return true; } }; }\n",
          "utf8"
        );
      } else {
        mkdirSync(join(req.worktreePath, "src/client"), { recursive: true });
        writeFileSync(
          join(req.worktreePath, "src/client/app.js"),
          "export function formatNotesList(notes){ return notes.length ? notes.map(n=>`- ${n.title}`).join('\\n') : '(empty)'; }\n",
          "utf8"
        );
      }
      return { ok: true, burn5hPct: 2, summary: `Mock implemented ${req.task.taskId}` };
    },
  });
}

export async function runNotesBenchmark(opts: { real: boolean; log?: (msg: string) => void }): Promise<BenchmarkReport> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const modes: BenchmarkModeResult[] = [];

  // Mode 1: Monolithic single-session baseline
  const monoDir = seedNotesRepo("mono");
  try {
    if (opts.real) {
      log("[bench] Running Mode 1: monolithic agy session...");
      const quotaAdapter = new LocalAgyAdapter("local-agy");
      const before = await quotaAdapter.getQuota();
      const res = await runMonolithicAgy(monoDir);
      const after = await quotaAdapter.getQuota();
      const tokens = extractAgyTokenUsage(res.stdout);
      modes.push({
        mode: "monolithic",
        ok: res.ok,
        durationMs: res.durationMs,
        window5hDeltaPct: computeQuotaDeltaPct(before, after, "window5hRemainingPct"),
        tokens,
        maxConcurrentRunning: 1,
        failovers: 0,
        note: res.ok ? "single session completed" : res.stderr.slice(0, 120) || "failed",
      });
    } else {
      modes.push({
        mode: "monolithic",
        ok: true,
        durationMs: 45,
        window5hDeltaPct: 6,
        tokens: null,
        maxConcurrentRunning: 1,
        failovers: 0,
        note: "simulated baseline (pass --real to run live agy)",
      });
    }
  } finally {
    rmSync(monoDir, { recursive: true, force: true });
  }

  // Mode 2: Synergy chunked SERIAL
  const serialDir = seedNotesRepo("serial");
  try {
    const state = initSynergyDir(serialDir);
    const plan = buildNotesPlan("SERIAL");
    applyPlanToState(serialDir, state, plan);

    const adapters = new Map<string, SlotAdapter>();
    if (opts.real) {
      log("[bench] Running Mode 2: Synergy SERIAL chunked (3 fresh agy sessions)...");
      adapters.set("local-agy", new LocalAgyAdapter("local-agy"));
    } else {
      state.slots = [
        {
          slotId: "mock-a",
          displayName: "Mock Serial Slot",
          backendType: "mock",
          supportedTiers: ["light", "balanced", "flagship"],
          status: "HEALTHY",
          quotaSnapshot: null,
          maxConcurrency: 1,
          activeChunks: 0,
          recentFailureRate: 0,
        },
      ];
      adapters.set("mock-a", makeMockNotesHandler("mock-a", 15));
    }

    const start = Date.now();
    const report = await executeQueue(serialDir, state, adapters, { autoMerge: true, log: () => {} });
    const durationMs = Date.now() - start;
    const totals = summarizeTokenBurn(state);
    const delta5h = state.usageHistory.reduce((acc, u) => acc + (u.window5hDeltaPct ?? 0), 0);

    modes.push({
      mode: "serial_chunked",
      ok: report.failedTasks.length === 0 && report.completedTasks.length === 3,
      durationMs,
      window5hDeltaPct: state.usageHistory.some((u) => u.window5hDeltaPct !== null)
        ? Number(delta5h.toFixed(2))
        : null,
      tokens: totals.totalTokens > 0 ? {
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        thinkingTokens: totals.thinkingTokens,
        cacheReadTokens: totals.cacheReadTokens,
        totalTokens: totals.totalTokens,
        numTurns: totals.turns,
      } : null,
      maxConcurrentRunning: report.maxConcurrentRunning,
      failovers: report.failovers,
      note: `${report.completedTasks.length}/3 chunks merged`,
    });
  } finally {
    rmSync(serialDir, { recursive: true, force: true });
  }

  // Mode 3: Synergy contracted PARALLEL
  const parallelDir = seedNotesRepo("parallel");
  try {
    const state = initSynergyDir(parallelDir);
    const plan = buildNotesPlan("PARALLEL");
    applyPlanToState(parallelDir, state, plan);

    const adapters = new Map<string, SlotAdapter>();
    if (opts.real) {
      log("[bench] Running Mode 3: Synergy PARALLEL contracted (local-agy sequential fallback)...");
      adapters.set("local-agy", new LocalAgyAdapter("local-agy"));
    } else {
      state.slots = [
        {
          slotId: "mock-a",
          displayName: "Mock Slot A",
          backendType: "mock",
          supportedTiers: ["light", "balanced", "flagship"],
          status: "HEALTHY",
          quotaSnapshot: null,
          maxConcurrency: 1,
          activeChunks: 0,
          recentFailureRate: 0,
        },
        {
          slotId: "mock-b",
          displayName: "Mock Slot B",
          backendType: "mock",
          supportedTiers: ["light", "balanced", "flagship"],
          status: "HEALTHY",
          quotaSnapshot: null,
          maxConcurrency: 1,
          activeChunks: 0,
          recentFailureRate: 0,
        },
      ];
      adapters.set("mock-a", makeMockNotesHandler("mock-a", 15));
      adapters.set("mock-b", makeMockNotesHandler("mock-b", 15));
    }

    const start = Date.now();
    const report = await executeQueue(parallelDir, state, adapters, { autoMerge: true, log: () => {} });
    const durationMs = Date.now() - start;
    const totals = summarizeTokenBurn(state);
    const delta5h = state.usageHistory.reduce((acc, u) => acc + (u.window5hDeltaPct ?? 0), 0);

    modes.push({
      mode: "parallel_contracted",
      ok: report.failedTasks.length === 0 && report.completedTasks.length === 3,
      durationMs,
      window5hDeltaPct: state.usageHistory.some((u) => u.window5hDeltaPct !== null)
        ? Number(delta5h.toFixed(2))
        : null,
      tokens: totals.totalTokens > 0 ? {
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        thinkingTokens: totals.thinkingTokens,
        cacheReadTokens: totals.cacheReadTokens,
        totalTokens: totals.totalTokens,
        numTurns: totals.turns,
      } : null,
      maxConcurrentRunning: report.maxConcurrentRunning,
      failovers: report.failovers,
      note: `${report.completedTasks.length}/3 chunks merged (maxConcurrent=${report.maxConcurrentRunning})`,
    });
  } finally {
    rmSync(parallelDir, { recursive: true, force: true });
  }

  return { real: opts.real, modes };
}

export function formatBenchmarkReport(report: BenchmarkReport): string {
  const lines = [
    `Notes Demo Benchmark (${report.real ? "REAL agy" : "MOCK dry-run"})`,
    "--------------------------------------------------------------------------------",
    "Mode                 | OK    | Duration | 5h Delta | Tokens  | MaxPar | Note",
    "--------------------------------------------------------------------------------",
  ];
  for (const m of report.modes) {
    const mode = m.mode.padEnd(20);
    const ok = (m.ok ? "PASS" : "FAIL").padEnd(5);
    const dur = `${m.durationMs}ms`.padEnd(8);
    const delta = (m.window5hDeltaPct !== null ? `${m.window5hDeltaPct}%` : "n/a").padEnd(8);
    const tok = (m.tokens ? String(m.tokens.totalTokens) : "n/a").padEnd(7);
    const par = String(m.maxConcurrentRunning).padEnd(6);
    lines.push(`${mode} | ${ok} | ${dur} | ${delta} | ${tok} | ${par} | ${m.note}`);
  }
  return lines.join("\n");
}
