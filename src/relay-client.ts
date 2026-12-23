import type {
  ChunkTask,
  ContractManifest,
  IssueProposal,
  KingdomState,
  QuotaTier,
} from "./schemas.js";
import type { StalenessAlert } from "./kingdom.js";

export interface RelayResult<T> {
  available: boolean;
  ok: boolean;
  data?: T;
  error?: string;
}

/**
 * Lightweight HTTP client for the Phase 2–3 Kingdom/Bridge relay.
 * Degrades cleanly (`available: false`) so Synergy keeps running in Git-only mode if relay drops.
 */
export class RelayClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, timeoutMs = 4_000) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<RelayResult<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const json = (await res.json()) as T & { error?: string; message?: string };
      if (!res.ok) {
        return {
          available: true,
          ok: false,
          error: json.error ?? json.message ?? `HTTP ${res.status}`,
        };
      }
      return { available: true, ok: true, data: json };
    } catch (err) {
      return {
        available: false,
        ok: false,
        error: `Relay unreachable (${err instanceof Error ? err.message : String(err)}) — continuing in Git-only mode.`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  getState(): Promise<RelayResult<{ state: KingdomState; alerts: StalenessAlert[] }>> {
    return this.request("GET", "/state");
  }

  join(payload: {
    teammateId: string;
    displayName: string;
    skills: string[];
    quotaTier: QuotaTier;
    resetsAt?: string | null;
  }): Promise<RelayResult<{ ok: boolean; kingdomGoal: string }>> {
    return this.request("POST", "/join", payload);
  }

  heartbeat(payload: {
    teammateId: string;
    quotaTier: QuotaTier;
    resetsAt?: string | null;
  }): Promise<RelayResult<{ ok: boolean }>> {
    return this.request("POST", "/heartbeat", payload);
  }

  nextTask(teammateId: string): Promise<
    RelayResult<{ ok: boolean; task: ChunkTask | null; contracts: ContractManifest[] }>
  > {
    return this.request("POST", "/tasks/next", { teammateId });
  }

  submitTask(
    taskId: string,
    payload: { teammateId: string; branch?: string; commit?: string | null; summary?: string }
  ): Promise<RelayResult<{ ok: boolean; task: ChunkTask }>> {
    return this.request("POST", `/tasks/${encodeURIComponent(taskId)}/submit`, payload);
  }

  createIssue(payload: {
    author: string;
    title: string;
    description: string;
    targetPaths?: string[];
    contractId?: string;
    proposedContractChanges?: string[];
    breaking?: boolean;
    tags?: string[];
    verificationCmd?: string;
    semantic?: boolean;
  }): Promise<RelayResult<{ ok: boolean; issue: IssueProposal }>> {
    return this.request("POST", "/issues", payload);
  }

  resolveIssue(
    issueId: string,
    payload: {
      decision: "APPROVE" | "DEFER" | "REJECT";
      resolutionNote?: string;
      assignTo?: string;
      autoAssign?: boolean;
    }
  ): Promise<
    RelayResult<{
      ok: boolean;
      message: string;
      issue: IssueProposal;
      spawnedTask?: ChunkTask;
      bumpedContract?: { contractId: string; version: string };
    }>
  > {
    return this.request("POST", `/issues/${encodeURIComponent(issueId)}/resolve`, payload);
  }
}
