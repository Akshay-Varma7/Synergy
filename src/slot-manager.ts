import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type {
  ChunkTask,
  ContainerRuntime,
  ContainerSlotConfig,
  EffortLevel,
  ModelTier,
  QuotaSnapshot,
  TokenUsage,
  WorkerSlot,
} from "./schemas.js";
import { WORKER_RESULT_JSON_SCHEMA } from "./schemas.js";
import type { RawWorkerFlag } from "./scope-flags.js";

export interface WorkerRunRequest {
  task: ChunkTask;
  worktreePath: string;
  prompt: string;
  model?: string;
  effort?: EffortLevel;
  sandbox?: boolean;
  timeoutMs?: number;
}

export interface WorkerRunResult {
  ok: boolean;
  exhausted: boolean;
  summary: string;
  flags: RawWorkerFlag[];
  error?: string;
  quotaBefore: QuotaSnapshot | null;
  quotaAfter: QuotaSnapshot | null;
  tokens?: TokenUsage | null;
  durationMs: number;
}

export interface SlotAdapter {
  readonly slotId: string;
  readonly backendType: WorkerSlot["backendType"];
  getQuota(): Promise<QuotaSnapshot | null>;
  runChunk(req: WorkerRunRequest): Promise<WorkerRunResult>;
}

const EXHAUSTION_PATTERNS = [
  /quota\s*(exhausted|exceeded|limit)/i,
  /rate\s*limit/i,
  /usage\s*limit/i,
  /\b429\b/,
  /resource_exhausted/i,
  /out of (credits|quota|tokens)/i,
];

export function looksLikeExhaustion(text: string): boolean {
  return EXHAUSTION_PATTERNS.some((re) => re.test(text));
}

function findNumberByKey(obj: unknown, keyRegex: RegExp): number | null {
  if (!obj || typeof obj !== "object") return null;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (keyRegex.test(k) && typeof v === "number" && Number.isFinite(v)) {
      if (v >= 0 && v <= 100) return v;
      if (v > 0 && v <= 1) return Math.round(v * 100);
    }
    if (v && typeof v === "object") {
      const nested = findNumberByKey(v, keyRegex);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function findStringByKey(obj: unknown, keyRegex: RegExp): string | null {
  if (!obj || typeof obj !== "object") return null;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (keyRegex.test(k) && typeof v === "string" && v.length > 0) {
      return v;
    }
    if (v && typeof v === "object") {
      const nested = findStringByKey(v, keyRegex);
      if (nested !== null) return nested;
    }
  }
  return null;
}

interface AgyUsageBucket {
  id?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface AgyUsageEnvelope {
  response?: string;
  command?: {
    name?: string;
    data?: {
      groups?: Array<{
        name?: string;
        buckets?: AgyUsageBucket[];
      }>;
    };
  };
}

function fractionToPct(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value >= 0 && value <= 1) return Number((value * 100).toFixed(2));
  if (value > 1 && value <= 100) return Number(value.toFixed(2));
  return null;
}

/** Parse `agy usage --json` (exact command.data.groups[].buckets[] format, with generic fallback). */
export function parseAgyUsageJson(rawStdout: string, now = new Date().toISOString()): QuotaSnapshot {
  try {
    const parsed = JSON.parse(rawStdout) as AgyUsageEnvelope & Record<string, unknown>;
    const groups = parsed.command?.data?.groups;

    if (Array.isArray(groups) && groups.length > 0) {
      const buckets = groups.flatMap((g) => (Array.isArray(g.buckets) ? g.buckets : []));
      const fiveHourBucket = buckets.find((b) => b.window === "5h" || b.id?.includes("5h"));
      const weeklyBucket = buckets.find((b) => b.window === "weekly" || b.id?.includes("weekly"));

      const window5hRemainingPct = fractionToPct(fiveHourBucket?.remaining_fraction);
      const windowWeeklyRemainingPct = fractionToPct(weeklyBucket?.remaining_fraction);
      const resetsAt = fiveHourBucket?.reset_time ?? weeklyBucket?.reset_time ?? null;

      return {
        window5hRemainingPct,
        windowWeeklyRemainingPct,
        resetsAt,
        rawSummary: (parsed.response ?? rawStdout).trim().slice(0, 400),
        confidence: "agy_usage_json",
        capturedAt: now,
      };
    }

    return {
      window5hRemainingPct: findNumberByKey(parsed, /(5h|five.?hour|session).*(pct|percent|remaining|fraction)?/i),
      windowWeeklyRemainingPct: findNumberByKey(parsed, /(week|7d).*(pct|percent|remaining|fraction)?/i),
      resetsAt: findStringByKey(parsed, /reset/i),
      rawSummary: rawStdout.trim().slice(0, 400),
      confidence: "agy_usage_json",
      capturedAt: now,
    };
  } catch {
    return {
      window5hRemainingPct: null,
      windowWeeklyRemainingPct: null,
      resetsAt: null,
      rawSummary: rawStdout.trim().slice(0, 400),
      confidence: "estimated",
      capturedAt: now,
    };
  }
}

export function computeQuotaDeltaPct(
  before: QuotaSnapshot | null,
  after: QuotaSnapshot | null,
  field: "window5hRemainingPct" | "windowWeeklyRemainingPct"
): number | null {
  const b = before?.[field];
  const a = after?.[field];
  if (typeof b !== "number" || typeof a !== "number") return null;
  return Number((b - a).toFixed(2));
}

function toTokenUsage(
  usage: Record<string, unknown>,
  numTurnsRaw: unknown
): TokenUsage {
  const asInt = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  return {
    inputTokens: asInt(usage.input_tokens ?? usage.inputTokens),
    outputTokens: asInt(usage.output_tokens ?? usage.outputTokens),
    thinkingTokens: asInt(usage.thinking_tokens ?? usage.thinkingTokens),
    cacheReadTokens: asInt(usage.cache_read_tokens ?? usage.cacheReadTokens),
    totalTokens: asInt(usage.total_tokens ?? usage.totalTokens),
    numTurns: asInt(numTurnsRaw),
  };
}

/**
 * Extract token telemetry from `agy -p --output-format json|stream-json` payloads.
 * Handles:
 *  - stream-json result event: { event: "result", result: { usage, num_turns } }
 *  - json flat envelope:       { usage, num_turns }
 *  - partial stream fallback:  sums latest `step_update.usage` per `step_index`
 */
export function extractAgyTokenUsage(rawStdout: string): TokenUsage | null {
  const lines = rawStdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        event?: string;
        usage?: Record<string, unknown>;
        num_turns?: unknown;
        result?: { usage?: Record<string, unknown>; num_turns?: unknown };
      };
      if (obj.result && typeof obj.result === "object" && obj.result.usage && typeof obj.result.usage === "object") {
        return toTokenUsage(obj.result.usage, obj.result.num_turns ?? obj.num_turns);
      }
      if (obj.usage && typeof obj.usage === "object") {
        return toTokenUsage(obj.usage, obj.num_turns);
      }
    } catch {
      // continue scanning backwards
    }
  }

  // Fallback for interrupted streams: aggregate the latest usage reported per step_index.
  const stepUsages = new Map<number, Record<string, unknown>>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        event?: string;
        step_update?: { step_index?: unknown; usage?: Record<string, unknown> };
      };
      if (
        obj.step_update &&
        typeof obj.step_update === "object" &&
        obj.step_update.usage &&
        typeof obj.step_update.usage === "object"
      ) {
        const idx = typeof obj.step_update.step_index === "number" ? obj.step_update.step_index : stepUsages.size;
        stepUsages.set(idx, obj.step_update.usage);
      }
    } catch {
      // skip non-JSON lines
    }
  }

  if (stepUsages.size === 0) return null;
  const totals = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
  for (const u of stepUsages.values()) {
    const parsed = toTokenUsage(u, 0);
    totals.input_tokens += parsed.inputTokens;
    totals.output_tokens += parsed.outputTokens;
    totals.thinking_tokens += parsed.thinkingTokens;
    totals.cache_read_tokens += parsed.cacheReadTokens;
    totals.total_tokens += parsed.totalTokens;
  }
  return toTokenUsage(totals, stepUsages.size);
}

function tryParseWorkerResult(
  value: unknown
): { summary?: string; status?: string; flags?: RawWorkerFlag[] } | null {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const inner = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof inner.summary === "string" || Array.isArray(inner.flags)) {
        return inner as { summary?: string; status?: string; flags?: RawWorkerFlag[] };
      }
    } catch {
      return { summary: trimmed.slice(0, 500), flags: [] };
    }
    return null;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (obj.structured_output && typeof obj.structured_output === "object") {
      return obj.structured_output as { summary?: string; status?: string; flags?: RawWorkerFlag[] };
    }
    if (typeof obj.summary === "string" || Array.isArray(obj.flags)) {
      return obj as { summary?: string; status?: string; flags?: RawWorkerFlag[] };
    }
    if (typeof obj.response === "string") {
      return tryParseWorkerResult(obj.response);
    }
  }
  return null;
}

export function parseWorkerStreamOutput(stdout: string): {
  summary: string;
  flags: RawWorkerFlag[];
  tokens: TokenUsage | null;
} {
  let parsedResult: { summary?: string; status?: string; flags?: RawWorkerFlag[] } | null = null;
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const candidate =
        (obj.result !== undefined ? tryParseWorkerResult(obj.result) : null) ??
        tryParseWorkerResult(obj);
      if (candidate) {
        parsedResult = candidate;
        break;
      }
    } catch {
      // continue scanning backwards
    }
  }

  return {
    summary: parsedResult?.summary ?? "Chunk completed.",
    flags: Array.isArray(parsedResult?.flags) ? parsedResult.flags : [],
    tokens: extractAgyTokenUsage(stdout),
  };
}

function buildAgyChunkArgs(req: WorkerRunRequest): string[] {
  const args = [
    "-p",
    req.prompt,
    "--output-format",
    "stream-json",
    "--json-schema",
    JSON.stringify(WORKER_RESULT_JSON_SCHEMA),
    "--effort",
    req.effort ?? req.task.effortLevel,
    "--mode",
    "auto",
  ];
  if (req.sandbox !== false) {
    args.push("--sandbox");
  }
  if (req.model) {
    args.push("--model", req.model);
  }
  return args;
}

function runSpawnedProcess(
  command: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let outBuf = "";
    let errBuf = "";
    let timedOut = false;

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, opts.timeoutMs)
      : null;

    child.stdout.on("data", (d) => {
      outBuf += d.toString();
    });
    child.stderr.on("data", (d) => {
      errBuf += d.toString();
    });
    child.on("close", (exitCode) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (exitCode ?? 1),
        stdout: outBuf,
        stderr: timedOut ? `${errBuf}\nTimed out after ${opts.timeoutMs}ms` : errBuf,
      });
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout: outBuf, stderr: String(err) });
    });
  });
}

function tierRank(tier: ModelTier): number {
  return tier === "light" ? 1 : tier === "balanced" ? 2 : 3;
}

/**
 * Score a slot for a given task.
 * Prefers healthy slots with quota headroom whose reset window expires soonest ("use before reset").
 */
export function scoreSlotForTask(slot: WorkerSlot, task: ChunkTask, nowMs = Date.now()): number {
  if (slot.status !== "HEALTHY") return -Infinity;
  if (slot.activeChunks >= slot.maxConcurrency) return -Infinity;

  const q5 = slot.quotaSnapshot?.window5hRemainingPct ?? 50;
  const normalizedQuota = q5 / 100;

  let urgencyReset = 0;
  if (slot.quotaSnapshot?.resetsAt) {
    const resetMs = Date.parse(slot.quotaSnapshot.resetsAt);
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      const hoursUntilReset = (resetMs - nowMs) / 3_600_000;
      urgencyReset = 1 / (1 + Math.max(0.25, hoursUntilReset));
    }
  }

  const fit = slot.supportedTiers.includes(task.modelTier)
    ? 1
    : Math.max(...slot.supportedTiers.map(tierRank)) > tierRank(task.modelTier)
      ? 0.7
      : 0.2;

  const loadPenalty = slot.activeChunks / Math.max(1, slot.maxConcurrency);

  return 3.0 * normalizedQuota + 1.5 * urgencyReset + 1.0 * fit - 1.2 * loadPenalty - 1.5 * slot.recentFailureRate;
}

export function selectBestSlot(slots: WorkerSlot[], task: ChunkTask, nowMs = Date.now()): WorkerSlot | null {
  let best: WorkerSlot | null = null;
  let bestScore = -Infinity;
  for (const slot of slots) {
    const score = scoreSlotForTask(slot, task, nowMs);
    if (score > bestScore) {
      bestScore = score;
      best = slot;
    }
  }
  return best;
}

/** Default Phase 1 v0.1 adapter wrapping the documented headless `agy` CLI. */
export class LocalAgyAdapter implements SlotAdapter {
  readonly slotId: string;
  readonly backendType = "local_agy" as const;

  constructor(slotId = "local-agy") {
    this.slotId = slotId;
  }

  async getQuota(): Promise<QuotaSnapshot | null> {
    try {
      const out = execFileSync("agy", ["usage", "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
      });
      return parseAgyUsageJson(out);
    } catch {
      return null;
    }
  }

  async runChunk(req: WorkerRunRequest): Promise<WorkerRunResult> {
    const start = Date.now();
    const quotaBefore = await this.getQuota();

    const args = buildAgyChunkArgs(req);
    const { code, stdout, stderr } = await runSpawnedProcess("agy", args, {
      cwd: req.worktreePath,
      timeoutMs: req.timeoutMs,
    });

    const quotaAfter = await this.getQuota();
    const durationMs = Date.now() - start;
    const combined = `${stdout}\n${stderr}`;

    if (code !== 0) {
      const exhausted = looksLikeExhaustion(combined);
      return {
        ok: false,
        exhausted,
        summary: exhausted ? "Slot hit quota/rate limit mid-chunk." : `agy exited with code ${code}`,
        flags: [],
        error: stderr.trim() || stdout.trim().slice(-500),
        quotaBefore,
        quotaAfter,
        tokens: extractAgyTokenUsage(stdout),
        durationMs,
      };
    }

    const parsed = parseWorkerStreamOutput(stdout);
    return {
      ok: true,
      exhausted: false,
      summary: parsed.summary,
      flags: parsed.flags,
      quotaBefore,
      quotaAfter,
      tokens: parsed.tokens,
      durationMs,
    };
  }
}

export type ContainerExecFn = (
  binary: string,
  args: string[],
  timeoutMs?: number
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Detect whether `docker` or `podman` is available on PATH. */
export function detectContainerRuntime(preferred: ContainerRuntime = "auto"): "docker" | "podman" {
  if (preferred === "docker" || preferred === "podman") {
    return preferred;
  }
  for (const candidate of ["docker", "podman"] as const) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore", timeout: 5_000 });
      return candidate;
    } catch {
      // try next runtime
    }
  }
  return "docker";
}

/**
 * Resolve the shared Git common dir for a host-created `git worktree` checkout.
 * Host worktrees store `gitdir: <repo>/.git/worktrees/<name>` in `.git`, so mounting
 * the common `.git` dir at the same absolute path lets `git` commands work inside containers.
 */
export function resolveGitWorktreeCommonDir(worktreePath: string): string | null {
  const dotGitPath = join(worktreePath, ".git");
  if (!existsSync(dotGitPath)) return null;
  try {
    const content = readFileSync(dotGitPath, "utf8").trim();
    const match = content.match(/^gitdir:\s*(.+)$/);
    if (!match) return null;
    const rawGitDir = match[1].trim();
    const gitDir = isAbsolute(rawGitDir) ? rawGitDir : resolve(worktreePath, rawGitDir);
    const commonDirFile = join(gitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const relCommon = readFileSync(commonDirFile, "utf8").trim();
      const commonDir = isAbsolute(relCommon) ? relCommon : resolve(gitDir, relCommon);
      return existsSync(commonDir) ? commonDir : null;
    }
    return existsSync(gitDir) ? gitDir : null;
  } catch {
    return null;
  }
}

/** Build isolated `docker|podman run` arguments mounting only the slot homeDir, worktree, git common dir & optional host agy binary. */
export function buildContainerRunArgs(
  config: ContainerSlotConfig,
  slotId: string,
  commandArgs: string[],
  worktreePath?: string
): string[] {
  const args = [
    "run",
    "--rm",
    "-e",
    `HOME=${config.containerHome}`,
    "-e",
    `SYNERGY_SLOT_ID=${slotId}`,
    "-v",
    `${config.homeDir}:${config.containerHome}:rw`,
  ];
  if (config.network) {
    args.push("--network", config.network);
  }
  const hasExplicitGitMount = (target: string) =>
    config.extraArgs.some((a) => a.includes(`:${target}`));
  if (worktreePath) {
    args.push("-v", `${worktreePath}:${config.containerWorkdir}:rw`, "-w", config.containerWorkdir);
    const commonGitDir = resolveGitWorktreeCommonDir(worktreePath);
    if (commonGitDir && !commonGitDir.startsWith(`${resolve(worktreePath)}/`) && !hasExplicitGitMount(commonGitDir)) {
      args.push("-v", `${commonGitDir}:${commonGitDir}:rw`);
      // Allow git commands inside container even when host UID differs from container UID.
      args.push(
        "-e",
        "GIT_CONFIG_COUNT=1",
        "-e",
        "GIT_CONFIG_KEY_0=safe.directory",
        "-e",
        `GIT_CONFIG_VALUE_0=${config.containerWorkdir}`
      );
    }
  }
  let binary = config.agyBinary;
  if (config.hostAgyPath) {
    const containerBin = "/usr/local/bin/agy";
    args.push("-v", `${config.hostAgyPath}:${containerBin}:ro`);
    binary = containerBin;
  }
  if (config.extraArgs.length > 0) {
    args.push(...config.extraArgs);
  }
  args.push(config.image, binary, ...commandArgs);
  return args;
}

/**
 * Phase 1 v0.2 concurrent slot adapter backed by Docker or Podman.
 * Each slot mounts its own isolated home directory & git worktree without touching host credentials.
 */
export class ContainerSlotAdapter implements SlotAdapter {
  readonly slotId: string;
  readonly backendType = "docker_container" as const;
  readonly config: ContainerSlotConfig;
  readonly runtime: "docker" | "podman";
  private readonly execFn: ContainerExecFn;

  constructor(slotId: string, config: ContainerSlotConfig, execFn?: ContainerExecFn) {
    this.slotId = slotId;
    this.config = config;
    this.runtime = detectContainerRuntime(config.runtime);
    this.execFn =
      execFn ?? ((binary, args, timeoutMs) => runSpawnedProcess(binary, args, { timeoutMs }));
  }

  async getQuota(): Promise<QuotaSnapshot | null> {
    const args = buildContainerRunArgs(this.config, this.slotId, ["usage", "--json"]);
    const res = await this.execFn(this.runtime, args, 20_000);
    if (res.code !== 0 || !res.stdout.trim()) return null;
    return parseAgyUsageJson(res.stdout);
  }

  async runChunk(req: WorkerRunRequest): Promise<WorkerRunResult> {
    const start = Date.now();
    const quotaBefore = await this.getQuota();
    const agyArgs = buildAgyChunkArgs(req);
    const args = buildContainerRunArgs(this.config, this.slotId, agyArgs, req.worktreePath);
    const { code, stdout, stderr } = await this.execFn(this.runtime, args, req.timeoutMs);

    const quotaAfter = await this.getQuota();
    const durationMs = Date.now() - start;
    const combined = `${stdout}\n${stderr}`;

    if (code !== 0) {
      const exhausted = looksLikeExhaustion(combined);
      return {
        ok: false,
        exhausted,
        summary: exhausted
          ? `Container slot ${this.slotId} hit quota/rate limit mid-chunk.`
          : `${this.runtime} container exited with code ${code}`,
        flags: [],
        error: stderr.trim() || stdout.trim().slice(-500),
        quotaBefore,
        quotaAfter,
        tokens: extractAgyTokenUsage(stdout),
        durationMs,
      };
    }

    const parsed = parseWorkerStreamOutput(stdout);
    return {
      ok: true,
      exhausted: false,
      summary: parsed.summary,
      flags: parsed.flags,
      quotaBefore,
      quotaAfter,
      tokens: parsed.tokens,
      durationMs,
    };
  }
}

/** Instantiate the appropriate runtime adapter for a configured WorkerSlot. */
export function createAdapterForSlot(slot: WorkerSlot): SlotAdapter | null {
  if (slot.backendType === "local_agy") {
    return new LocalAgyAdapter(slot.slotId);
  }
  if (slot.backendType === "docker_container" && slot.container) {
    return new ContainerSlotAdapter(slot.slotId, slot.container);
  }
  return null;
}

export type MockRunHandler = (
  req: WorkerRunRequest,
  attempt: number
) => Promise<{
  ok: boolean;
  exhausted?: boolean;
  summary: string;
  flags?: RawWorkerFlag[];
  burn5hPct?: number;
  error?: string;
}>;

/** Scriptable adapter for deterministic failover, routing, and scope-flag tests. */
export class MockSlotAdapter implements SlotAdapter {
  readonly slotId: string;
  readonly backendType = "mock" as const;
  private remaining5hPct: number;
  private remainingWeeklyPct: number;
  private readonly resetsAt: string;
  private readonly handler: MockRunHandler;
  private attempts = 0;

  constructor(opts: {
    slotId: string;
    remaining5hPct?: number;
    remainingWeeklyPct?: number;
    resetsAt?: string;
    handler: MockRunHandler;
  }) {
    this.slotId = opts.slotId;
    this.remaining5hPct = opts.remaining5hPct ?? 80;
    this.remainingWeeklyPct = opts.remainingWeeklyPct ?? 70;
    this.resetsAt = opts.resetsAt ?? new Date(Date.now() + 2 * 3_600_000).toISOString();
    this.handler = opts.handler;
  }

  async getQuota(): Promise<QuotaSnapshot> {
    return {
      window5hRemainingPct: this.remaining5hPct,
      windowWeeklyRemainingPct: this.remainingWeeklyPct,
      resetsAt: this.resetsAt,
      confidence: "mock",
      capturedAt: new Date().toISOString(),
    };
  }

  async runChunk(req: WorkerRunRequest): Promise<WorkerRunResult> {
    const start = Date.now();
    this.attempts += 1;
    const quotaBefore = await this.getQuota();
    const res = await this.handler(req, this.attempts);
    const burn = res.burn5hPct ?? (res.ok ? 4 : 1);
    this.remaining5hPct = Math.max(0, Number((this.remaining5hPct - burn).toFixed(2)));
    const quotaAfter = await this.getQuota();

    return {
      ok: res.ok,
      exhausted: Boolean(res.exhausted),
      summary: res.summary,
      flags: res.flags ?? [],
      error: res.error,
      quotaBefore,
      quotaAfter,
      durationMs: Date.now() - start,
    };
  }
}
