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

export const ContainerRuntimeSchema = z.enum(["auto", "docker", "podman"]);
export type ContainerRuntime = z.infer<typeof ContainerRuntimeSchema>;

export const ContainerSlotConfigSchema = z.object({
  runtime: ContainerRuntimeSchema.default("auto"),
  image: z.string().min(1),
  homeDir: z.string().min(1),
  containerWorkdir: z.string().default("/workspace"),
  containerHome: z.string().default("/home/synergy"),
  network: z.string().optional(),
  extraArgs: z.array(z.string()).default([]),
  agyBinary: z.string().default("agy"),
  hostAgyPath: z.string().optional(),
});
export type ContainerSlotConfig = z.infer<typeof ContainerSlotConfigSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  thinkingTokens: z.number().int().min(0).default(0),
  cacheReadTokens: z.number().int().min(0).default(0),
  totalTokens: z.number().int().min(0).default(0),
  numTurns: z.number().int().min(0).default(0),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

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
  container: ContainerSlotConfigSchema.optional(),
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
  source: z.enum(["planned", "missing_dependency", "issue_proposal"]).default("planned"),
  modelTier: ModelTierSchema.default("balanced"),
  effortLevel: EffortLevelSchema.default("medium"),
  contractRefs: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
  ownershipGlobs: z.array(z.string()).min(1),
  readOnlyPaths: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  verificationCmd: z.string(),
  capabilityKey: z.string().optional(),
  state: ChunkStateSchema.default("QUEUED"),
  assignedSlotId: z.string().nullable().default(null),
  assignee: z.string().nullable().default(null),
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
  tokens: TokenUsageSchema.nullable().optional(),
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

// --- Phase 2 & 3: The Kingdom & The Bridge schemas ---

export const QuotaTierSchema = z.enum(["HIGH", "MED", "LOW", "EXHAUSTED", "UNKNOWN"]);
export type QuotaTier = z.infer<typeof QuotaTierSchema>;

export const TeammatePresenceSchema = z.object({
  teammateId: z.string(),
  displayName: z.string(),
  skills: z.array(z.string()).default([]),
  activeTaskIds: z.array(z.string()).default([]),
  activeContracts: z.array(z.string()).default([]),
  quotaTier: QuotaTierSchema.default("UNKNOWN"),
  resetsAt: z.string().nullable().default(null),
  lastActiveAt: z.string(),
  lastHeartbeatAt: z.string(),
});
export type TeammatePresence = z.infer<typeof TeammatePresenceSchema>;

export const ConflictSeveritySchema = z.enum([
  "NONE",
  "LOW_OVERLAP",
  "CONTRACT_BREAKING",
  "GOAL_CONFLICT",
]);
export type ConflictSeverity = z.infer<typeof ConflictSeveritySchema>;

export const ConflictReportSchema = z.object({
  severity: ConflictSeveritySchema,
  overlappingPaths: z.array(z.string()).default([]),
  affectedTasks: z.array(z.string()).default([]),
  affectedContracts: z.array(z.string()).default([]),
  suggestedResolutions: z.array(z.string()).default([]),
  summary: z.string(),
});
export type ConflictReport = z.infer<typeof ConflictReportSchema>;

export const IssueStatusSchema = z.enum([
  "PENDING_ADMIN",
  "APPROVED",
  "DEFERRED",
  "REJECTED",
]);
export type IssueStatus = z.infer<typeof IssueStatusSchema>;

export const IssueProposalSchema = z.object({
  issueId: z.string(),
  author: z.string(),
  title: z.string(),
  description: z.string(),
  targetPaths: z.array(z.string()).default([]),
  contractId: z.string().optional(),
  proposedContractChanges: z.array(z.string()).default([]),
  breaking: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  verificationCmd: z.string().default("npm test"),
  status: IssueStatusSchema.default("PENDING_ADMIN"),
  conflictReport: ConflictReportSchema,
  adminDecision: z.enum(["APPROVE", "DEFER", "REJECT"]).nullable().default(null),
  resolutionNote: z.string().nullable().default(null),
  spawnedTaskId: z.string().nullable().default(null),
  assignedTo: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type IssueProposal = z.infer<typeof IssueProposalSchema>;

export const KingdomConfigSchema = z.object({
  relayUrl: z.string().url(),
  teammateId: z.string(),
  displayName: z.string(),
  skills: z.array(z.string()).default([]),
  remoteName: z.string().default("origin"),
  staleTaskMinutes: z.number().positive().default(20),
  idleTeammateMinutes: z.number().positive().default(10),
});
export type KingdomConfig = z.infer<typeof KingdomConfigSchema>;

export const KingdomStateSchema = z.object({
  version: z.literal("0.2").default("0.2"),
  goal: z.string().default("Hackathon Kingdom"),
  integrationBranch: z.string().default("synergy/main"),
  teammates: z.record(z.string(), TeammatePresenceSchema).default({}),
  contracts: z.record(z.string(), ContractManifestSchema).default({}),
  ownershipLedger: z.array(OwnershipLeaseSchema).default([]),
  tasks: z.record(z.string(), ChunkTaskSchema).default({}),
  issues: z.array(IssueProposalSchema).default([]),
  updatedAt: z.string(),
});
export type KingdomState = z.infer<typeof KingdomStateSchema>;

export const RelayEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), kingdomGoal: z.string(), timestamp: z.string() }),
  z.object({ type: z.literal("heartbeat"), teammate: TeammatePresenceSchema, timestamp: z.string() }),
  z.object({ type: z.literal("task_assigned"), taskId: z.string(), assignee: z.string(), timestamp: z.string() }),
  z.object({ type: z.literal("task_updated"), taskId: z.string(), state: ChunkStateSchema, timestamp: z.string() }),
  z.object({ type: z.literal("contract_bumped"), contractId: z.string(), version: z.string(), timestamp: z.string() }),
  z.object({ type: z.literal("issue_created"), issue: IssueProposalSchema, timestamp: z.string() }),
  z.object({ type: z.literal("issue_resolved"), issue: IssueProposalSchema, timestamp: z.string() }),
  z.object({ type: z.literal("sync_push"), branch: z.string(), author: z.string(), timestamp: z.string() }),
]);
export type RelayEvent = z.infer<typeof RelayEventSchema>;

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
  kingdom: KingdomConfigSchema.optional(),
  issues: z.array(IssueProposalSchema).default([]),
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

/** Minimal JSON Schema for Layer 2 semantic conflict checks via headless `agy`. */
export const SEMANTIC_CONFLICT_JSON_SCHEMA = {
  type: "object",
  required: ["hasConflict", "severity", "summary", "affectedTasks", "suggestedResolutions"],
  properties: {
    hasConflict: { type: "boolean" },
    severity: { type: "string", enum: ["NONE", "LOW_OVERLAP", "GOAL_CONFLICT", "CONTRACT_BREAKING"] },
    summary: { type: "string" },
    affectedTasks: { type: "array", items: { type: "string" } },
    suggestedResolutions: { type: "array", items: { type: "string" } },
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
