import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SynergyStateSchema, type SynergyState } from "./schemas.js";

export const SYNERGY_DIR = ".synergy";
export const STATE_FILE = "state.json";

export function synergyDir(repoRoot: string): string {
  return join(repoRoot, SYNERGY_DIR);
}

export function statePath(repoRoot: string): string {
  return join(synergyDir(repoRoot), STATE_FILE);
}

export function createEmptyState(): SynergyState {
  return {
    version: "0.1",
    integrationBranch: "synergy/main",
    slots: [
      {
        slotId: "local-agy",
        displayName: "Local agy (Sequential Fallback)",
        backendType: "local_agy",
        supportedTiers: ["light", "balanced", "flagship"],
        status: "HEALTHY",
        quotaSnapshot: null,
        maxConcurrency: 1,
        activeChunks: 0,
        recentFailureRate: 0,
      },
    ],
    contracts: {},
    ownershipLedger: [],
    tasks: {},
    flags: [],
    mergeQueue: [],
    usageHistory: [],
    lastPlan: null,
    issues: [],
  };
}

export function loadState(repoRoot: string): SynergyState {
  const path = statePath(repoRoot);
  if (!existsSync(path)) {
    return createEmptyState();
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return SynergyStateSchema.parse(raw);
}

export function saveState(repoRoot: string, state: SynergyState): void {
  const parsed = SynergyStateSchema.parse(state);
  const path = statePath(repoRoot);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

export function initSynergyDir(repoRoot: string): SynergyState {
  const dir = synergyDir(repoRoot);
  mkdirSync(join(dir, "contracts"), { recursive: true });
  mkdirSync(join(dir, "worktrees"), { recursive: true });
  mkdirSync(join(dir, "flags"), { recursive: true });
  const state = loadState(repoRoot);
  saveState(repoRoot, state);
  return state;
}
