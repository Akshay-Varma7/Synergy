import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContractManifest, OwnershipLease } from "./schemas.js";
import { synergyDir } from "./store.js";

/** Normalize a relative POSIX-style file path for deterministic glob matching. */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Lightweight glob matcher supporting `**`, `*`, and `?` over POSIX paths.
 * Avoids pulling in external dependencies for the Phase 1 v0.1 ownership gate.
 */
export function globToRegExp(glob: string): RegExp {
  const normalized = normalizePath(glob);
  let regex = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesAnyGlob(filePath: string, globs: string[]): boolean {
  const normalized = normalizePath(filePath);
  return globs.some((g) => globToRegExp(g).test(normalized));
}

export type AccessRing = "WRITE_OWNED" | "READ_ONLY" | "OUT_OF_SCOPE";

export function classifyFileAccess(
  filePath: string,
  ownedGlobs: string[],
  readOnlyGlobs: string[] = []
): AccessRing {
  if (matchesAnyGlob(filePath, ownedGlobs)) {
    return "WRITE_OWNED";
  }
  if (matchesAnyGlob(filePath, readOnlyGlobs)) {
    return "READ_ONLY";
  }
  return "OUT_OF_SCOPE";
}

export interface OwnershipCheckResult {
  passed: boolean;
  allowedFiles: string[];
  violations: string[];
}

export function checkOwnershipDiff(
  changedFiles: string[],
  ownedGlobs: string[]
): OwnershipCheckResult {
  const allowedFiles: string[] = [];
  const violations: string[] = [];
  for (const file of changedFiles) {
    const norm = normalizePath(file);
    if (norm.startsWith(".synergy/")) {
      continue;
    }
    if (matchesAnyGlob(norm, ownedGlobs)) {
      allowedFiles.push(norm);
    } else {
      violations.push(norm);
    }
  }
  return {
    passed: violations.length === 0,
    allowedFiles,
    violations,
  };
}

export function bumpSemver(version: string, breaking: boolean): string {
  const [major, minor, patch] = version.split(".").map((n) => Number(n));
  if (breaking) {
    return `${major + 1}.0.0`;
  }
  return `${major}.${minor + 1}.${patch === 0 ? 0 : 0}`;
}

/** Render a concise, human-readable CONTRACT.md brief referencing contract.json (never duplicating schemas manually). */
export function renderContractMarkdown(contract: ContractManifest): string {
  const lines: string[] = [
    `# Contract: ${contract.contractId}@${contract.version}`,
    "",
    `> **Title:** ${contract.title}  `,
    `> **Owner Task:** \`${contract.ownerTaskId}\` | **Status:** \`${contract.status}\`  `,
    `> **Source of Truth:** \`contract.json\` (machine-validated)`,
    "",
    "## Ownership Globs (`WRITE_OWNED`)",
    ...contract.ownershipGlobs.map((g) => `- \`${g}\``),
    "",
  ];

  if (contract.interfaceSummary.length > 0) {
    lines.push("## Interface Summary", ...contract.interfaceSummary.map((s) => `- ${s}`), "");
  }

  if (contract.invariants.length > 0) {
    lines.push("## Invariants (Why)", ...contract.invariants.map((inv) => `- ${inv}`), "");
  }

  if (contract.consumers.length > 0) {
    lines.push("## Consumers (Trust, Do Not Re-Implement)", ...contract.consumers.map((c) => `- \`${c}\``), "");
  }

  lines.push("## Verification", `\`\`\`bash\n${contract.verificationCmd}\n\`\`\``, "");
  return lines.join("\n");
}

export function writeHybridContract(repoRoot: string, contract: ContractManifest): {
  jsonPath: string;
  mdPath: string;
} {
  const dir = join(synergyDir(repoRoot), "contracts", contract.contractId);
  mkdirSync(dir, { recursive: true });
  const jsonPath = join(dir, "contract.json");
  const mdPath = join(dir, "CONTRACT.md");
  writeFileSync(jsonPath, JSON.stringify(contract, null, 2) + "\n", "utf8");
  writeFileSync(mdPath, renderContractMarkdown(contract), "utf8");
  return { jsonPath, mdPath };
}

/** Find any other task that currently holds a lease matching `filePath`. */
export function findConflictingLease(
  ledger: OwnershipLease[],
  filePath: string,
  requestingTaskId: string
): OwnershipLease | null {
  const norm = normalizePath(filePath);
  for (const lease of ledger) {
    if (lease.taskId !== requestingTaskId && globToRegExp(lease.glob).test(norm)) {
      return lease;
    }
  }
  return null;
}
