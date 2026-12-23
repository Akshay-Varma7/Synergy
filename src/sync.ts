import { execFileSync } from "node:child_process";
import { WebSocket } from "ws";
import type { RelayEvent } from "./schemas.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function hasGitRemote(repoRoot: string, remoteName = "origin"): boolean {
  try {
    const remotes = git(repoRoot, ["remote"]).split("\n").map((r) => r.trim());
    return remotes.includes(remoteName);
  } catch {
    return false;
  }
}

/** Non-destructive host-agnostic push of a task branch (never force-pushes). */
export function pushTaskBranch(
  repoRoot: string,
  branch: string,
  remoteName = "origin"
): { pushed: boolean; message: string } {
  if (!hasGitRemote(repoRoot, remoteName)) {
    return { pushed: false, message: `No git remote '${remoteName}' configured; kept local commit only.` };
  }
  try {
    git(repoRoot, ["push", remoteName, branch]);
    return { pushed: true, message: `Pushed ${branch} to ${remoteName}.` };
  } catch (err) {
    return { pushed: false, message: `Git push failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Fetch and fast-forward/report updates on the shared integration branch (`synergy/main`). */
export function syncIntegrationBranch(
  repoRoot: string,
  integrationBranch = "synergy/main",
  remoteName = "origin"
): { synced: boolean; updated: boolean; message: string } {
  if (!hasGitRemote(repoRoot, remoteName)) {
    return {
      synced: false,
      updated: false,
      message: `No git remote '${remoteName}' configured (local-only mode).`,
    };
  }

  try {
    git(repoRoot, ["fetch", remoteName, integrationBranch]);
  } catch {
    return {
      synced: true,
      updated: false,
      message: `Remote branch ${remoteName}/${integrationBranch} does not exist yet.`,
    };
  }

  const localRef = (() => {
    try {
      return git(repoRoot, ["rev-parse", integrationBranch]);
    } catch {
      return null;
    }
  })();
  const remoteRef = git(repoRoot, ["rev-parse", "FETCH_HEAD"]);

  if (!localRef) {
    git(repoRoot, ["branch", integrationBranch, remoteRef]);
    return {
      synced: true,
      updated: true,
      message: `Created local ${integrationBranch} from ${remoteName}/${integrationBranch}.`,
    };
  }

  if (localRef === remoteRef) {
    return { synced: true, updated: false, message: `${integrationBranch} is already up to date.` };
  }

  // Fast-forward only if local is strictly behind remote; otherwise report divergence safely.
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", localRef, remoteRef], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    const headBranch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (headBranch === integrationBranch) {
      git(repoRoot, ["merge", "--ff-only", remoteRef]);
    } else {
      git(repoRoot, ["branch", "-f", integrationBranch, remoteRef]);
    }
    return {
      synced: true,
      updated: true,
      message: `Fast-forwarded ${integrationBranch} to ${remoteRef.slice(0, 7)}.`,
    };
  } catch {
    return {
      synced: true,
      updated: false,
      message: `${integrationBranch} has diverged from ${remoteName}/${integrationBranch}; manual merge recommended.`,
    };
  }
}

export interface AutoSyncWatcherOptions {
  repoRoot: string;
  relayUrl?: string;
  integrationBranch?: string;
  remoteName?: string;
  pollIntervalMs?: number;
  debounceMs?: number;
  onSync?: (result: { synced: boolean; updated: boolean; message: string; reason: string }) => void;
  onStatus?: (status: "ws_connected" | "ws_disconnected" | "polling") => void;
  wsFactory?: (url: string) => WebSocket;
}

export interface AutoSyncWatcher {
  triggerSync: (reason?: string) => Promise<void>;
  close: () => void;
}

function toWsUrl(relayUrl: string): string {
  const base = relayUrl.replace(/\/+$/, "");
  if (base.startsWith("ws://") || base.startsWith("wss://")) {
    return base.endsWith("/ws") ? base : `${base}/ws`;
  }
  return `${base.replace(/^http/, "ws")}/ws`;
}

/**
 * Phase 3 WS auto-sync watcher with graceful Git-only polling fallback.
 * - Subscribes to relay `/ws` for sub-second sync on `sync_push`, `contract_bumped`, or `task_updated`.
 * - Single-flight debounced sync prevents overlapping `git fetch` races.
 * - Automatically falls back to periodic polling when WS drops and reconnects with backoff.
 */
export function startAutoSyncWatcher(opts: AutoSyncWatcherOptions): AutoSyncWatcher {
  const integrationBranch = opts.integrationBranch ?? "synergy/main";
  const remoteName = opts.remoteName ?? "origin";
  const pollIntervalMs = opts.pollIntervalMs ?? 12_000;
  const debounceMs = opts.debounceMs ?? 200;
  const makeWs = opts.wsFactory ?? ((url: string) => new WebSocket(url));

  let closed = false;
  let syncing = false;
  let pendingReason: string | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectDelayMs = 1_000;
  let ws: WebSocket | null = null;

  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const startPolling = () => {
    if (closed || pollTimer) return;
    opts.onStatus?.("polling");
    pollTimer = setInterval(() => {
      scheduleSync("poll");
    }, pollIntervalMs);
  };

  const runSync = async (reason: string): Promise<void> => {
    if (closed) return;
    if (syncing) {
      pendingReason = reason;
      return;
    }
    syncing = true;
    try {
      const res = syncIntegrationBranch(opts.repoRoot, integrationBranch, remoteName);
      opts.onSync?.({ ...res, reason });
    } finally {
      syncing = false;
      if (pendingReason && !closed) {
        const nextReason = pendingReason;
        pendingReason = null;
        await runSync(nextReason);
      }
    }
  };

  const scheduleSync = (reason: string) => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSync(reason);
    }, debounceMs);
  };

  const shouldSyncForEvent = (evt: RelayEvent): boolean => {
    if (evt.type === "sync_push" || evt.type === "contract_bumped") return true;
    if (evt.type === "task_updated" && (evt.state === "READY_TO_MERGE" || evt.state === "MERGED")) {
      return true;
    }
    return false;
  };

  const connectWs = () => {
    if (closed || !opts.relayUrl) return;
    const url = toWsUrl(opts.relayUrl);
    try {
      ws = makeWs(url);
    } catch {
      startPolling();
      reconnectTimer = setTimeout(connectWs, reconnectDelayMs);
      reconnectDelayMs = Math.min(15_000, reconnectDelayMs * 2);
      return;
    }

    const currentWs = ws;
    currentWs.on("open", () => {
      if (closed) return;
      reconnectDelayMs = 1_000;
      stopPolling();
      opts.onStatus?.("ws_connected");
    });

    currentWs.on("message", (raw) => {
      if (closed) return;
      try {
        const evt = JSON.parse(raw.toString()) as RelayEvent;
        if (shouldSyncForEvent(evt)) {
          scheduleSync(`ws:${evt.type}`);
        }
      } catch {
        // ignore malformed frames
      }
    });

    const handleDrop = () => {
      if (closed || ws !== currentWs) return;
      ws = null;
      opts.onStatus?.("ws_disconnected");
      startPolling();
      if (!reconnectTimer) {
        const delay = reconnectDelayMs;
        reconnectDelayMs = Math.min(15_000, reconnectDelayMs * 2);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectWs();
        }, delay);
      }
    };

    currentWs.on("close", handleDrop);
    currentWs.on("error", handleDrop);
  };

  // Run initial sync immediately on startup.
  void runSync("startup");

  if (opts.relayUrl) {
    connectWs();
  } else {
    startPolling();
  }

  return {
    triggerSync: (reason = "manual") => runSync(reason),
    close: () => {
      closed = true;
      stopPolling();
      if (debounceTimer) clearTimeout(debounceTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        ws.removeAllListeners();
        ws.close();
        ws = null;
      }
    },
  };
}
