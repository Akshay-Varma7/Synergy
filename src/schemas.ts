import { z } from "zod";

export const ModelTierSchema = z.enum(["light", "balanced", "flagship"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const EffortLevelSchema = z.enum(["low", "medium", "high"]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const TopologySchema = z.enum(["SERIAL", "PARALLEL", "HYBRID"]);
export type Topology = z.infer<typeof TopologySchema>;

export const SlotStatusSchema = z.enum([
  "HEALTHY",
  "COOLDOWN",
  "EXHAUSTED",
  "OFFLINE",
  "AUTH_REQUIRED",
]);
export type SlotStatus = z.infer<typeof SlotStatusSchema>;

export const BackendTypeSchema = z.enum([
  "local_agy",
  "docker_container",
  "sdk_api",
  "mock",
]);
export type BackendType = z.infer<typeof BackendTypeSchema>;

export const QuotaSnapshotSchema = z.object({
  window5hRemainingPct: z.number().min(0).max(100).nullable().default(null),
  windowWeeklyRemainingPct: z.number().min(0).max(100).nullable().default(null),
  resetsAt: z.string().nullable().default(null),
  rawSummary: z.string().optional(),
  confidence: z.enum(["agy_usage_json", "estimated", "mock"]).default("estimated"),
  capturedAt: z.string(),
});
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;

export const WorkerSlotSchema = z.object({
  slotId: z.string(),
  displayName: z.string(),
  backendType: BackendTypeSchema,
  supportedTiers: z.array(ModelTierSchema).min(1),
  status: SlotStatusSchema,
  quotaSnapshot: QuotaSnapshotSchema.nullable().default(null),
  maxConcurrency: z.number().int().positive().default(1),
  activeChunks: z.number().int().min(0).default(0),
  recentFailureRate: z.number().min(0).max(1).default(0),
});
export type WorkerSlot = z.infer<typeof WorkerSlotSchema>;

export const ContractManifestSchema = z.object({
  contractId: z.string(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, "Expected semver X.Y.Z"),
  status: z.enum(["DRAFT", "LOCKED", "AMENDMENT_PENDING"]).default("LOCKED"),
  ownerTaskId: z.string(),
  title: z.string(),
  schemaPaths: z.array(z.string()).default([]),
  ownershipGlobs: z.array(z.string()).min(1),
  readOnlyRefs: z.array(z.string()).default([]),
  interfaceSummary: z.array(z.string()).default([]),
  invariants: z.array(z.string()).default([]),
  verificationCmd: z.string(),
  consumers: z.array(z.string()).default([]),
});
export type ContractManifest = z.infer<typeof ContractManifestSchema>;

export const ChunkStateSchema = z.enum([
  "UNASSIGNED",
  "QUEUED",
  "IN_PROGRESS",
  "PAUSED_AMENDMENT",
  "READY_TO_MERGE",
  "MERGED",
  "FAILED",
]);
export type ChunkState = z.infer<typeof ChunkStateSchema>;

export const CheckpointSchema = z.object({
  branch: z.string(),
  worktreePath: z.string(),
  lastCommit: z.string().nullable().default(null),
  summary: z.string(),
  lastError: z.string().nullable().default(null),
  attempts: z.number().int().min(0).default(0),
  updatedAt: z.string(),
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;

export const ChunkTaskSchema = z.object({
  taskId: z.string(),
  goalId: z.string(),
  title: z.string(),
  description: z.string(),
  source: z.enum(["planned", "missing_dependency"]).default("planned"),
  modelTier: ModelTierSchema.default("balanced"),
  effortLevel: EffortLevelSchema.default("medium"),
  contractRefs: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
  ownershipGlobs: z.array(z.string()).min(1),
  readOnlyPaths: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  verificationCmd: z.string(),
  capabilityKey: z.string().optional(),
  state: ChunkStateSchema.default("QUEUED"),
  assignedSlotId: z.string().nullable().default(null),
  checkpoint: CheckpointSchema.nullable().default(null),
  createdAt: z.string(),
});
export type ChunkTask = z.infer<typeof ChunkTaskSchema>;

export const ExecutionPlanSchema = z.object({
  goalId: z.string(),
  goal: z.string(),
  topology: TopologySchema,
  rationale: z.string(),
  contracts: z.array(ContractManifestSchema).default([]),
  chunks: z.array(ChunkTaskSchema).min(1),
  createdAt: z.string(),
});
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

export const ScopeFlagSchema = z.discriminatedUnion("kind", [
  z.object({
    flagId: z.string(),
    kind: z.literal("CLAIM_UNOWNED_FILE"),
    taskId: z.string(),
    filePath: z.string(),
    reason: z.string(),
    status: z.enum(["PENDING", "AUTO_EXPANDED", "ESCALATED", "REJECTED"]).default("PENDING"),
    createdAt: z.string(),
    resolutionNote: z.string().optional(),
  }),
  z.object({
    flagId: z.string(),
    kind: z.literal("AMENDMENT_REQUEST"),
    taskId: z.string(),
    contractId: z.string(),
    current: z.string(),
    needed: z.string(),
    reason: z.string(),
    breaking: z.boolean(),
    status: z.enum(["PENDING", "APPROVED", "REJECTED"]).default("PENDING"),
    newVersion: z.string().optional(),
    createdAt: z.string(),
    resolutionNote: z.string().optional(),
  }),
  z.object({
    flagId: z.string(),
    kind: z.literal("MISSING_DEPENDENCY_TASK"),
    taskId: z.string(),
    capabilityKey: z.string(),
    title: z.string(),
    description: z.string(),
    suggestedGlobs: z.array(z.string()).min(1),
    suggestedVerificationCmd: z.string().default("echo 'verify missing dependency'"),
    contractRef: z.string().optional(),
    status: z.enum(["PENDING", "QUEUED", "DUPLICATE"]).default("PENDING"),
    linkedTaskId: z.string().optional(),
    createdAt: z.string(),
    resolutionNote: z.string().optional(),
  }),
]);
export type ScopeFlag = z.infer<typeof ScopeFlagSchema>;

export const UsageDeltaSchema = z.object({
  taskId: z.string(),
  slotId: z.string(),
  before: QuotaSnapshotSchema.nullable(),
  after: QuotaSnapshotSchema.nullable(),
  window5hDeltaPct: z.number().nullable(),
  windowWeeklyDeltaPct: z.number().nullable(),
  durationMs: z.number().int().min(0),
  succeeded: z.boolean(),
  failoverFromSlotId: z.string().nullable().default(null),
  recordedAt: z.string(),
});
export type UsageDelta = z.infer<typeof UsageDeltaSchema>;

export const MergeQueueEntrySchema = z.object({
  entryId: z.string(),
  taskId: z.string(),
  branch: z.string(),
  worktreePath: z.string(),
  commit: z.string().nullable(),
  verificationPassed: z.boolean(),
  ownershipPassed: z.boolean(),
  status: z.enum(["PENDING", "MERGED", "FAILED"]).default("PENDING"),
  queuedAt: z.string(),
  mergedAt: z.string().nullable().default(null),
});
export type MergeQueueEntry = z.infer<typeof MergeQueueEntrySchema>;

export const OwnershipLeaseSchema = z.object({
  glob: z.string(),
  taskId: z.string(),
  source: z.enum(["contract", "auto_expanded"]),
  grantedAt: z.string(),
});
export type OwnershipLease = z.infer<typeof OwnershipLeaseSchema>;

export const SynergyStateSchema = z.object({
  version: z.literal("0.1"),
  integrationBranch: z.string().default("synergy/main"),
  slots: z.array(WorkerSlotSchema).default([]),
  contracts: z.record(z.string(), ContractManifestSchema).default({}),
  ownershipLedger: z.array(OwnershipLeaseSchema).default([]),
  tasks: z.record(z.string(), ChunkTaskSchema).default({}),
  flags: z.array(ScopeFlagSchema).default([]),
  mergeQueue: z.array(MergeQueueEntrySchema).default([]),
  usageHistory: z.array(UsageDeltaSchema).default([]),
  lastPlan: ExecutionPlanSchema.nullable().default(null),
});
export type SynergyState = z.infer<typeof SynergyStateSchema>;

/** Minimal JSON Schema string passed to `agy -p --json-schema` for planning. */
export const EXECUTION_PLAN_JSON_SCHEMA = {
  type: "object",
  required: ["topology", "rationale", "contracts", "chunks"],
  properties: {
    topology: { type: "string", enum: ["SERIAL", "PARALLEL", "HYBRID"] },
    rationale: { type: "string" },
    contracts: {
      type: "array",
      items: {
        type: "object",
        required: ["contractId", "version", "ownerTaskId", "title", "ownershipGlobs", "verificationCmd"],
        properties: {
          contractId: { type: "string" },
          version: { type: "string" },
          ownerTaskId: { type: "string" },
          title: { type: "string" },
          ownershipGlobs: { type: "array", items: { type: "string" } },
          readOnlyRefs: { type: "array", items: { type: "string" } },
          interfaceSummary: { type: "array", items: { type: "string" } },
          invariants: { type: "array", items: { type: "string" } },
          verificationCmd: { type: "string" },
          consumers: { type: "array", items: { type: "string" } },
        },
      },
    },
    chunks: {
      type: "array",
      items: {
        type: "object",
        required: ["taskId", "title", "description", "ownershipGlobs", "verificationCmd"],
        properties: {
          taskId: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          modelTier: { type: "string", enum: ["light", "balanced", "flagship"] },
          effortLevel: { type: "string", enum: ["low", "medium", "high"] },
          contractRefs: { type: "array", items: { type: "string" } },
          dependsOn: { type: "array", items: { type: "string" } },
          ownershipGlobs: { type: "array", items: { type: "string" } },
          readOnlyPaths: { type: "array", items: { type: "string" } },
          acceptanceCriteria: { type: "array", items: { type: "string" } },
          verificationCmd: { type: "string" },
          capabilityKey: { type: "string" },
        },
      },
    },
  },
} as const;

/** Minimal JSON Schema for worker output & optional ScopeFlags emitted by a chunk. */
export const WORKER_RESULT_JSON_SCHEMA = {
  type: "object",
  required: ["summary", "status", "flags"],
  properties: {
    summary: { type: "string" },
    status: { type: "string", enum: ["COMPLETED", "BLOCKED", "PARTIAL"] },
    flags: {
      type: "array",
      items: {
        type: "object",
        required: ["kind"],
        properties: {
          kind: {
            type: "string",
            enum: ["CLAIM_UNOWNED_FILE", "AMENDMENT_REQUEST", "MISSING_DEPENDENCY_TASK"],
          },
          filePath: { type: "string" },
          contractId: { type: "string" },
          current: { type: "string" },
          needed: { type: "string" },
          reason: { type: "string" },
          breaking: { type: "boolean" },
          capabilityKey: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          suggestedGlobs: { type: "array", items: { type: "string" } },
          suggestedVerificationCmd: { type: "string" },
          contractRef: { type: "string" },
        },
      },
    },
  },
} as const;
