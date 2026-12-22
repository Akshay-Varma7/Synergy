import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { synergyDir } from "./store.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function isGitRepo(repoRoot: string): boolean {
  try {
    return git(repoRoot, ["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
}

export function currentBranch(repoRoot: string): string {
  return git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

export function ensureBranchExists(repoRoot: string, branchName: string, baseRef = "HEAD"): void {
  try {
    git(repoRoot, ["rev-parse", "--verify", branchName]);
  } catch {
    git(repoRoot, ["branch", branchName, baseRef]);
  }
}

export function branchNameForTask(taskId: string): string {
  const safe = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  return `synergy/task-${safe}`;
}

export function createTaskWorktree(
  repoRoot: string,
  taskId: string,
  baseBranch = "synergy/main"
): { worktreePath: string; branch: string } {
  ensureBranchExists(repoRoot, baseBranch);
  const branch = branchNameForTask(taskId);
  const worktreesRoot = join(synergyDir(repoRoot), "worktrees");
  mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = join(worktreesRoot, taskId.replace(/[^a-zA-Z0-9._-]/g, "-"));

  if (existsSync(worktreePath)) {
    return { worktreePath, branch };
  }

  let branchExists = false;
  try {
    git(repoRoot, ["rev-parse", "--verify", branch]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists) {
    git(repoRoot, ["worktree", "add", worktreePath, branch]);
  } else {
    git(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseBranch]);
  }

  return { worktreePath, branch };
}

export function removeTaskWorktree(repoRoot: string, worktreePath: string): void {
  if (!existsSync(worktreePath)) return;
  try {
    git(repoRoot, ["worktree", "remove", "--force", worktreePath]);
  } catch {
    // Keep best-effort cleanup safe
  }
}

/** List changed files (tracked + untracked) relative to the task's base branch. */
export function listChangedFiles(worktreePath: string, baseBranch = "synergy/main"): string[] {
  const files = new Set<string>();
  const tryLines = (args: string[]) => {
    try {
      const out = git(worktreePath, args);
      if (out) {
        for (const line of out.split("\n")) {
          const trimmed = line.trim();
          if (trimmed) files.add(trimmed);
        }
      }
    } catch {
      // Ignore if diff target doesn't exist yet
    }
  };

  tryLines(["diff", "--name-only", `${baseBranch}...HEAD`]);
  tryLines(["diff", "--name-only"]);
  tryLines(["diff", "--name-only", "--cached"]);
  tryLines(["ls-files", "--others", "--exclude-standard"]);

  return Array.from(files).sort();
}

export function diffSummary(worktreePath: string, baseBranch = "synergy/main"): string {
  try {
    const committed = git(worktreePath, ["diff", "--stat", `${baseBranch}...HEAD`]);
    const working = git(worktreePath, ["diff", "--stat"]);
    return [committed, working].filter(Boolean).join("\n") || "(no file changes)";
  } catch {
    return "(diff unavailable)";
  }
}

/** Save a clean WIP checkpoint commit inside the chunk's worktree. */
export function commitCheckpoint(worktreePath: string, message: string): string | null {
  git(worktreePath, ["add", "-A"]);
  const status = git(worktreePath, ["status", "--porcelain"]);
  if (!status) {
    try {
      return git(worktreePath, ["rev-parse", "--short", "HEAD"]);
    } catch {
      return null;
    }
  }
  git(worktreePath, ["commit", "-m", message]);
  return git(worktreePath, ["rev-parse", "--short", "HEAD"]);
}

/**
 * Merge a verified task branch into the shared integration branch (`synergy/main`)
 * without browser PR friction. Uses a dedicated temporary integration worktree when
 * the caller's main working tree is on another branch or dirty.
 */
export function mergeTaskBranch(
  repoRoot: string,
  branch: string,
  integrationBranch = "synergy/main"
): { merged: boolean; commit: string | null; error?: string } {
  ensureBranchExists(repoRoot, integrationBranch);
  const current = currentBranch(repoRoot);
  if (current === integrationBranch) {
    try {
      git(repoRoot, ["merge", "--no-ff", branch, "-m", `synergy: merge ${branch}`]);
      return { merged: true, commit: git(repoRoot, ["rev-parse", "--short", "HEAD"]) };
    } catch (err) {
      try {
        git(repoRoot, ["merge", "--abort"]);
      } catch {
        // ignore
      }
      return { merged: false, commit: null, error: String(err) };
    }
  }

  const mergeDir = join(synergyDir(repoRoot), "worktrees", "__integration__");
  try {
    if (!existsSync(mergeDir)) {
      git(repoRoot, ["worktree", "add", mergeDir, integrationBranch]);
    }
    git(mergeDir, ["merge", "--no-ff", branch, "-m", `synergy: merge ${branch}`]);
    const commit = git(mergeDir, ["rev-parse", "--short", "HEAD"]);
    return { merged: true, commit };
  } catch (err) {
    try {
      git(mergeDir, ["merge", "--abort"]);
    } catch {
      // ignore
    }
    return { merged: false, commit: null, error: String(err) };
  } finally {
    removeTaskWorktree(repoRoot, mergeDir);
  }
}
