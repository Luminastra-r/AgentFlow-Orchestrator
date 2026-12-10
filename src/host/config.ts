import { z } from 'zod';
import { DshRuntimeConfigSchema } from '../infrastructure/adapters/deepseek-harness/runtime.js';
import { WorkerIdentitySchema } from '../infrastructure/security/worker-identity.js';

/** One model endpoint. `builder` runs inside DSH through the egress gateway;
 * `planner`/`reviewer` are called by the Host through ModelGateway. */
export const ModelSpecSchema = z.strictObject({
  providerId: z.string().min(1),
  /** Base URL as the provider documents it. Only the origin is used as the
   * egress upstream; the full URL is used for direct Host-side calls. */
  baseUrl: z.string().min(1),
  protocol: z.enum(['openai-completions', 'anthropic-messages']).default('openai-completions'),
  credentialEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  model: z.string().min(1),
  /** Upstream model ids this endpoint may echo back instead of the requested one.
   * Routers commonly report the canonical upstream id while accepting the public
   * alias, and in some cases only in streaming responses. Anything not listed here
   * still fails MODEL_MISMATCH, so a silent model substitution stays impossible. */
  acceptResponseModel: z.array(z.string().min(1)).max(8).optional(),
  displayName: z.string().min(1).optional(),
});
export type ModelSpec = z.infer<typeof ModelSpecSchema>;

/** Stable registry id for one model endpoint. The Planner bootstrap and the Host
 * registry must agree on this string, or a role's own route model falls outside
 * its approved profile list. */
export function profileIdFor(spec: Pick<ModelSpec, 'providerId' | 'model'>): string {
  const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'model';
  return `${slug(spec.providerId)}-${slug(spec.model)}`;
}

/**
 * LOCAL_TRUSTED: single-user local development. No extra Windows account, no
 * administrator rights, no sealed signing key, no network ACL. Workspace, tool
 * permission, egress, UNKNOWN and fence guarantees still apply; OS-level sandbox
 * isolation is explicitly NOT provided.
 *
 * ISOLATED: everything LOCAL_TRUSTED does, plus a separate Worker principal, a
 * boundary proof and a sealed approval signing root.
 */
export const HostModeSchema = z.enum(['LOCAL_TRUSTED', 'ISOLATED']);

export const ProductionHostConfigSchema = z.strictObject({
  mode: HostModeSchema.default('LOCAL_TRUSTED'),
  /** Explicit acknowledgement required for LOCAL_TRUSTED: the operator accepts
   * that tool-level limits are not OS-level isolation. */
  acceptSharedPrincipalRisk: z.boolean().default(false),

  dbPath: z.string().min(1),
  directory: z.string().min(1),
  evidenceRoot: z.string().min(1),
  workspaceRoot: z.string().min(1),
  projectId: z.uuid(),
  planId: z.uuid(),
  workspaceAlias: z.string().min(1),
  roles: z.record(z.string(), z.string()),
  budgets: z.record(z.string(), z.string()),
  worktrees: z.strictObject({
    repositoryRoot: z.string(), root: z.string(), baseCommit: z.string(),
    expectedPathsByTask: z.record(z.string(), z.array(z.string())),
  }),
  integration: z.strictObject({
    root: z.string(), branch: z.string(),
    check: z.strictObject({ executable: z.string(), args: z.array(z.string()), timeoutMs: z.number() }),
  }),
  formal: z.strictObject({ contract: z.json(), coverage: z.json(), policy: z.json() }),
  repair: z.strictObject({ maxRepairsPerTask: z.number(), maxRepairsPerRun: z.number(), maxAttemptsPerTask: z.number() }),
  planning: z.strictObject({ mode: z.enum(['APPROVED_PLAN_REUSE', 'PER_TASK']), replanFromGeneration: z.number().int().min(1).max(10) }),
  maxConcurrentTasks: z.number().int().min(1).max(4),
  /** How Builder prompts are authorized. A paid endpoint needs a billing
   * authorization; a free-tier endpoint is declared with its attestation. */
  executionChannel: z.enum(['PAID_PROVIDER', 'FREE_PROVIDER_TEST']).default('PAID_PROVIDER'),
  /** Safety bound on live Builder calls per authorization, not a progress cap. */
  maxLiveCalls: z.number().int().min(1).default(10000),
  /** Operator declaration recorded with a free-tier live authorization. */
  freeTierAttestation: z.string().min(1).optional(),
  /** Required for PAID_PROVIDER: the operator states the external account hard limit
   * they are relying on. Paid execution stays fail-closed without it, because the
   * dispatch guard refuses to spend money against an unattested account boundary. */
  billingAttestation: z.string().min(1).optional(),
  runtime: DshRuntimeConfigSchema,

  /** At least planner and builder. `reviewer` defaults to `planner`, which is
   * allowed: independence is about execution, not vendor diversity. */
  models: z.strictObject({
    planner: ModelSpecSchema,
    reviewer: ModelSpecSchema.optional(),
    builder: ModelSpecSchema,
  }),

  egress: z.strictObject({
    budgetPolicy: z.enum(['MONITOR_ONLY', 'LIMIT_ENFORCED']),
    limits: z.strictObject({
      maxProviderRequestsPerPrompt: z.number().int().min(1), maxProviderRequestsPerAttempt: z.number().int().min(1),
      maxProviderRequestsPerTask: z.number().int().min(1), maxProviderRequestsPerRun: z.number().int().min(1),
      maxOutputTokensPerRequest: z.number().int().min(1),
      maxTotalTokensPerTask: z.number().int().min(1).optional(), maxEstimatedCostPerTask: z.number().int().min(0).optional(),
    }),
    retryMaxAttempts: z.number().int().min(0).max(8).default(6),
    minRequestIntervalMs: z.number().int().min(0).max(60000).default(0),
    transientRetryBudgetMs: z.number().int().min(0).max(600000).default(120000),
    retryBaseDelayMs: z.number().int().min(10).max(60000).default(1000),
    firstResponseTimeoutMs: z.number().int().min(100).optional(),
    streamIdleTimeoutMs: z.number().int().min(100).optional(),
    totalTimeoutMs: z.number().int().min(1000).optional(),
  }),
  recovery: z.strictObject({
    enabled: z.literal(true), approvedBy: z.string().min(1),
    scope: z.literal('APPROVED_LOCAL_PATCH_RECOVERY'),
    maxRecoveriesPerTask: z.number().int().min(1).max(5),
  }).optional(),
  night: z.strictObject({
    timezone: z.string().min(1), start: z.string().regex(/^\d{2}:\d{2}$/),
    end: z.string().regex(/^\d{2}:\d{2}$/), finishRunningTask: z.boolean().default(true),
  }),
  control: z.strictObject({ statusPath: z.string().min(1), lockPath: z.string().min(1), reportPath: z.string().min(1) }),

  /** ISOLATED only: a real token probe must exist and show separated principals. */
  boundaryProof: z.strictObject({
    path: z.string().min(1),
    maxAgeMs: z.number().int().positive().optional(),
    expectedWorkerSid: z.string().optional(),
    requireSeparatedPrincipal: z.boolean().default(true),
  }).optional(),
  /** ISOLATED only: the provisioned untrusted Worker principal. */
  worker: WorkerIdentitySchema.optional(),

  approval: z.strictObject({
    /** SEALED: DPAPI-signed receipt (ISOLATED). LOCAL: a durable operator
     * confirmation bound to the plan hash, no signing key required. */
    mode: z.enum(['SEALED', 'LOCAL']).default('LOCAL'),
    requireReceipt: z.boolean().default(true),
  }).default({ mode: 'LOCAL', requireReceipt: true }),

  maxRunMs: z.number().int().positive().optional(),
});
export type ProductionHostConfig = z.infer<typeof ProductionHostConfigSchema>;

/** Cross-field rules a per-field schema cannot express. */
export function assertConfigConsistency(config: ProductionHostConfig): void {
  const problems: string[] = [];
  if (config.mode === 'LOCAL_TRUSTED' && config.acceptSharedPrincipalRisk !== true) {
    problems.push('LOCAL_TRUSTED requires acceptSharedPrincipalRisk=true: tool limits are not OS isolation');
  }
  if (config.mode === 'ISOLATED') {
    if (!config.boundaryProof) problems.push('ISOLATED requires boundaryProof');
    if (!config.worker) problems.push('ISOLATED requires a Worker principal');
    if (config.approval.mode !== 'SEALED') problems.push('ISOLATED requires approval.mode=SEALED');
  }
  if (config.mode === 'LOCAL_TRUSTED' && config.approval.mode === 'SEALED' && !process.env.AGENTFLOW_APPROVAL_KEY_FILE) {
    problems.push('approval.mode=SEALED requires AGENTFLOW_APPROVAL_KEY_FILE');
  }
  if (problems.length) {
    const error = new Error(problems.join('; '));
    Object.assign(error, { code: 'HOST_CONFIG_INVALID' });
    throw error;
  }
}
