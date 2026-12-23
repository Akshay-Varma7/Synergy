import { execFileSync, spawn } from "node:child_process";
import type { ChunkTask, EffortLevel, ModelTier, QuotaSnapshot, WorkerSlot } from "./schemas.js";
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

    const { code, stdout, stderr } = await new Promise<{
      code: number;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      const child = spawn("agy", args, {
        cwd: req.worktreePath,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let outBuf = "";
      let errBuf = "";
      let timedOut = false;

      const timer = req.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
          }, req.timeoutMs)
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
          stderr: timedOut ? `${errBuf}\nTimed out after ${req.timeoutMs}ms` : errBuf,
        });
      });
      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        resolve({ code: 127, stdout: outBuf, stderr: String(err) });
      });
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
        durationMs,
      };
    }

    // Extract the last JSON payload (NDJSON stream-json emits one event per line).
    let parsedResult: { summary?: string; status?: string; flags?: RawWorkerFlag[] } | null = null;
    for (const line of stdout.split("\n").reverse()) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof obj.summary === "string" || Array.isArray(obj.flags)) {
          parsedResult = obj as { summary?: string; status?: string; flags?: RawWorkerFlag[] };
          break;
        }
        if (obj.result && typeof obj.result === "object") {
          parsedResult = obj.result as { summary?: string; status?: string; flags?: RawWorkerFlag[] };
          break;
        }
        if (typeof obj.result === "string") {
          try {
            const inner = JSON.parse(obj.result) as { summary?: string; status?: string; flags?: RawWorkerFlag[] };
            if (typeof inner.summary === "string") {
              parsedResult = inner;
              break;
            }
          } catch {
            parsedResult = { summary: obj.result, flags: [] };
            break;
          }
        }
      } catch {
        // continue scanning backwards
      }
    }

    return {
      ok: true,
      exhausted: false,
      summary: parsedResult?.summary ?? "Chunk completed.",
      flags: Array.isArray(parsedResult?.flags) ? parsedResult.flags : [],
      quotaBefore,
      quotaAfter,
      durationMs,
    };
  }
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
