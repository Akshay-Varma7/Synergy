import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  EXECUTION_PLAN_JSON_SCHEMA,
  ExecutionPlanSchema,
  type ChunkTask,
  type ContractManifest,
  type ExecutionPlan,
} from "./schemas.js";

function buildPlannerPrompt(goal: string): string {
  return [
    "You are the Synergy Phase 1 Planner.",
    "Decompose the user goal into a minimal ExecutionPlan.",
    "Rules:",
    "- Prefer SERIAL for small/coupled tasks (<3 independent modules); prefer PARALLEL only when file ownership is disjoint.",
    "- Every parallel chunk MUST have explicit disjoint ownershipGlobs and a concrete local verificationCmd.",
    "- Emit concise frozen contracts before parallel chunks so workers trust interfaces instead of re-implementing them.",
    "- Assign the lightest sufficient modelTier ('light'|'balanced'|'flagship') and effortLevel ('low'|'medium'|'high').",
    "",
    `Goal: ${goal}`,
  ].join("\n");
}

function normalizePlanPayload(goal: string, raw: Record<string, unknown>, now: string): ExecutionPlan {
  const goalId = `goal-${randomUUID().slice(0, 6)}`;
  const rawContracts = Array.isArray(raw.contracts) ? (raw.contracts as Record<string, unknown>[]) : [];
  const rawChunks = Array.isArray(raw.chunks) ? (raw.chunks as Record<string, unknown>[]) : [];

  const contracts: ContractManifest[] = rawContracts.map((c, idx) => ({
    contractId: String(c.contractId ?? `contract-${idx + 1}`),
    version: /^\d+\.\d+\.\d+$/.test(String(c.version ?? "")) ? String(c.version) : "1.0.0",
    status: "LOCKED",
    ownerTaskId: String(c.ownerTaskId ?? `task-${idx + 1}`),
    title: String(c.title ?? `Contract ${idx + 1}`),
    schemaPaths: [],
    ownershipGlobs: Array.isArray(c.ownershipGlobs) && c.ownershipGlobs.length > 0
      ? c.ownershipGlobs.map(String)
      : ["src/**"],
    readOnlyRefs: Array.isArray(c.readOnlyRefs) ? c.readOnlyRefs.map(String) : [],
    interfaceSummary: Array.isArray(c.interfaceSummary) ? c.interfaceSummary.map(String) : [],
    invariants: Array.isArray(c.invariants) ? c.invariants.map(String) : [],
    verificationCmd: String(c.verificationCmd ?? "npm test"),
    consumers: Array.isArray(c.consumers) ? c.consumers.map(String) : [],
  }));

  const chunks: ChunkTask[] = rawChunks.map((ch, idx) => ({
    taskId: String(ch.taskId ?? `chunk-${idx + 1}`),
    goalId,
    title: String(ch.title ?? `Chunk ${idx + 1}`),
    description: String(ch.description ?? goal),
    source: "planned",
    modelTier: (ch.modelTier as ChunkTask["modelTier"]) ?? "balanced",
    effortLevel: (ch.effortLevel as ChunkTask["effortLevel"]) ?? "medium",
    contractRefs: Array.isArray(ch.contractRefs) ? ch.contractRefs.map(String) : [],
    tags: Array.isArray(ch.tags) ? ch.tags.map(String) : [],
    dependsOn: Array.isArray(ch.dependsOn) ? ch.dependsOn.map(String) : [],
    ownershipGlobs: Array.isArray(ch.ownershipGlobs) && ch.ownershipGlobs.length > 0
      ? ch.ownershipGlobs.map(String)
      : ["src/**"],
    readOnlyPaths: Array.isArray(ch.readOnlyPaths) ? ch.readOnlyPaths.map(String) : ["."],
    acceptanceCriteria: Array.isArray(ch.acceptanceCriteria) ? ch.acceptanceCriteria.map(String) : [],
    verificationCmd: String(ch.verificationCmd ?? "npm test"),
    capabilityKey: typeof ch.capabilityKey === "string" ? ch.capabilityKey : undefined,
    state: "QUEUED",
    assignedSlotId: null,
    assignee: null,
    checkpoint: null,
    createdAt: now,
  }));

  return ExecutionPlanSchema.parse({
    goalId,
    goal,
    topology: (raw.topology as ExecutionPlan["topology"]) ?? "SERIAL",
    rationale: String(raw.rationale ?? "Generated execution plan."),
    contracts,
    chunks: chunks.length > 0 ? chunks : [
      {
        taskId: "chunk-1",
        goalId,
        title: goal.slice(0, 60),
        description: goal,
        source: "planned",
        modelTier: "balanced",
        effortLevel: "medium",
        contractRefs: [],
        dependsOn: [],
        ownershipGlobs: ["**/*"],
        readOnlyPaths: ["."],
        acceptanceCriteria: [],
        verificationCmd: "npm test",
        state: "QUEUED",
        assignedSlotId: null,
        checkpoint: null,
        createdAt: now,
      },
    ],
    createdAt: now,
  });
}

/** Generate a structured ExecutionPlan using headless `agy -p --json-schema`. */
export function generatePlanWithAgy(goal: string, repoRoot: string): ExecutionPlan {
  const prompt = buildPlannerPrompt(goal);
  const raw = execFileSync(
    "agy",
    [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(EXECUTION_PLAN_JSON_SCHEMA),
      "--effort",
      "medium",
      "--mode",
      "plan",
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    }
  );

  const envelope = JSON.parse(raw) as Record<string, unknown>;
  const parseJsonString = (s: string): Record<string, unknown> => {
    const cleaned = s.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    return JSON.parse(cleaned) as Record<string, unknown>;
  };

  let payload: Record<string, unknown>;
  if (envelope.structured_output && typeof envelope.structured_output === "object") {
    payload = envelope.structured_output as Record<string, unknown>;
  } else if (envelope.result && typeof envelope.result === "object") {
    const r = envelope.result as Record<string, unknown>;
    payload =
      r.structured_output && typeof r.structured_output === "object"
        ? (r.structured_output as Record<string, unknown>)
        : r;
  } else if (typeof envelope.result === "string") {
    payload = parseJsonString(envelope.result);
  } else if (typeof envelope.response === "string") {
    payload = parseJsonString(envelope.response);
  } else {
    payload = envelope;
  }

  return normalizePlanPayload(goal, payload, new Date().toISOString());
}

export function formatPlanSummary(plan: ExecutionPlan): string {
  const lines = [
    `ExecutionPlan (${plan.goalId})`,
    `  Goal:      ${plan.goal}`,
    `  Topology:  ${plan.topology}`,
    `  Rationale: ${plan.rationale}`,
    `  Contracts: ${plan.contracts.length}`,
  ];
  for (const c of plan.contracts) {
    lines.push(`    - ${c.contractId}@${c.version} [owner=${c.ownerTaskId}] globs=${c.ownershipGlobs.join(", ")}`);
  }
  lines.push(`  Chunks:    ${plan.chunks.length}`);
  for (const ch of plan.chunks) {
    lines.push(
      `    - ${ch.taskId} (${ch.modelTier}/${ch.effortLevel}): ${ch.title} | owns=${ch.ownershipGlobs.join(", ")} | verify="${ch.verificationCmd}"`
    );
  }
  return lines.join("\n");
}

/** Human-in-the-loop default gate before spending worker tokens. */
export async function confirmPlanInteractive(plan: ExecutionPlan): Promise<boolean> {
  console.log("\n" + formatPlanSummary(plan) + "\n");
  if (!stdin.isTTY) {
    console.log("Non-interactive terminal detected; pass --auto to execute without prompting.");
    return false;
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question("Approve plan and start worker chunks? [y/N]: ");
    return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
  } finally {
    rl.close();
  }
}
