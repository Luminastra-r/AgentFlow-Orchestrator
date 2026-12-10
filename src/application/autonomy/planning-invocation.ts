import { z } from 'zod';
import { Id } from '../../domain/models.js';
import { ensure } from '../../domain/errors.js';
import type { ModelProvider } from '../../ports/model-provider.js';
import type { OperationAdapter, OperationResponse } from '../../ports/operation-adapter.js';
import type { ExecutionKernel } from '../execution/kernel.js';
import type { EvidenceService } from '../execution/evidence.js';
import { BudgetService } from '../execution/budget.js';
import { OperationService } from '../execution/operations.js';
import type { PlanProposalGeneration } from './plan-proposal.js';

const NilUuid = '00000000-0000-4000-8000-000000000000';
const TextBound = z.string().min(1).max(1024 * 1024);

export interface PlanningInvocationDeps {
  readonly kernel: ExecutionKernel;
  readonly evidence: EvidenceService;
  readonly budget: BudgetService;
  readonly provider: ModelProvider;
  /** Billing identity recorded on the Operation and the ledger. */
  readonly providerId: string;
  readonly modelId: string;
  /** Model value sent to the provider endpoint. */
  readonly requestedModel: string;
  readonly projectId: string;
  readonly pricingSnapshotId: string;
  readonly executionRoleId?: string;
  readonly maxOutputTokens: number;
  readonly estimatedInputTokens: number;
  readonly timeoutMs: number;
}

interface PlanningResult {
  readonly text: string;
  readonly finish: string;
  readonly usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null;
}

/**
 * A real Planner call happens before any Task or Attempt exists. This service
 * attributes that call to the Project through the same `external_operations`,
 * `budget_reservations` and `budget_ledger_entries` rows used by Builder work.
 * It never creates a Task, an Attempt, or a second cost book.
 */
export class PlanningInvocationService {
  private readonly operations: OperationService;
  private readonly results = new Map<string, PlanningResult>();
  constructor(private readonly deps: PlanningInvocationDeps) {
    const adapter: OperationAdapter = {
      id: deps.providerId,
      provider: deps.providerId,
      capabilities: { idempotentSubmit: false, query: false },
      submit: request => this.call(request),
      query: async () => ({ outcome: 'MANUAL_REVIEW_REQUIRED' as const, externalOperationId: null, usage: null, detail: 'Planning provider has no request-scoped usage query; the reservation stays UNKNOWN' }),
      cancel: async () => ({ isolated: false, detail: 'Local abort does not confirm a remote stop' }),
    };
    this.operations = new OperationService(deps.kernel, deps.evidence, deps.budget, [adapter]);
  }

  private async call(request: { operationId: string; payload: unknown }): Promise<OperationResponse> {
    const payload = z.strictObject({ request_id: Id, prompt: TextBound }).parse(request.payload);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), this.deps.timeoutMs);
    let text = '', finish = 'unknown', usage: PlanningResult['usage'] = null;
    try {
      // The planning request keeps the existing streaming path: a reasoning
      // model can stay silent for a long time before its first token.
      for await (const event of this.deps.provider.stream({
        request_id: payload.request_id, project_id: this.deps.projectId, plan_version_id: NilUuid, task_id: NilUuid, attempt_id: NilUuid,
        role_id: this.deps.executionRoleId ?? 'planner', messages: [{ role: 'user', content: payload.prompt }],
        max_output_tokens: this.deps.maxOutputTokens, estimated_input_tokens: this.deps.estimatedInputTokens,
        response_format: 'text', timeout: this.deps.timeoutMs, provider_id: this.deps.providerId, requested_model: this.deps.requestedModel,
        operation_id: request.operationId,
      }, controller.signal)) {
        if (event.type === 'text')
          text += event.text;
        else if (event.type === 'usage')
          usage = this.usageOf(event.usage) ?? usage;
        else if (event.type === 'complete') {
          usage = this.usageOf(event.response.usage) ?? usage;
          finish = event.response.finish_reason;
        }
      }
      if (text)
        this.deps.evidence.recorder('PROVIDER_CONFIRMATION', 'planning-invocation').record({
          projectId: this.deps.projectId, operationId: request.operationId, evidenceType: 'PLANNING_MODEL_RESPONSE',
          content: { request_id: payload.request_id, provider: this.deps.providerId, model: this.deps.modelId, finish, text: text.slice(0, 200000) },
        }, `planning/${payload.request_id}/response`);
      this.results.set(request.operationId, { text, finish, usage });
      return usage
        ? { status: 'SUCCEEDED', externalOperationId: null, usage, detail: 'Planner completion with final provider usage' }
        : { status: 'UNKNOWN', externalOperationId: null, usage: null, detail: 'Planner final usage is unavailable; reservation retained as UNKNOWN' };
    }
    catch {
      // Without a confirmed provider outcome the call is never resent. The
      // existing UNKNOWN reservation and recovery paths apply unchanged.
      this.results.delete(request.operationId);
      return { status: 'UNKNOWN', externalOperationId: null, usage: null, detail: 'Planner provider outcome is unknown; no replay attempted' };
    }
    finally { clearTimeout(timer); }
  }

  private usageOf(value: { input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null; usage_source: string; usage_status: string }) {
    return value.usage_source === 'PROVIDER_RESPONSE' && value.usage_status === 'REPORTED' && value.input_tokens !== null && value.output_tokens !== null && value.cached_input_tokens !== null
      ? { inputTokens: value.input_tokens, outputTokens: value.output_tokens, cachedTokens: value.cached_input_tokens }
      : null;
  }

  /** One metered real Planner request. Revisions create their own Operation. */
  async generate(prompt: string, key: string): Promise<PlanProposalGeneration> {
    const requestId = this.deps.kernel.runtime.id(), scope = `${key}/${requestId}`;
    const operation = this.operations.prepareProject({
      projectId: this.deps.projectId, operationType: 'MODEL_INVOCATION', provider: this.deps.providerId, modelId: this.deps.modelId,
      idempotencyKey: scope, payload: { request_id: requestId, prompt },
      paid: true, pricingSnapshotId: this.deps.pricingSnapshotId, maxDispatches: 1,
      ...(this.deps.executionRoleId ? { executionRoleId: this.deps.executionRoleId } : {}),
    }, `${scope}/prepare`);
    const reserved = this.deps.budget.reserve(operation.id, { inputTokens: this.deps.estimatedInputTokens, outputTokens: this.deps.maxOutputTokens, cachedTokens: 0 }, `${scope}/reserve`);
    if (!reserved.allowed)
      throw Object.assign(new Error(`Planning reservation was rejected: ${reserved.reason}`), { code: 'PLANNING_BUDGET_REJECTED' });
    const dispatched = await this.operations.dispatch(operation.id, { request_id: requestId, prompt }, `${scope}/dispatch`, this.deps.timeoutMs + 10000);
    ensure(dispatched.status === 'SUCCEEDED', 'PLANNING_OPERATION_UNKNOWN', `Planner operation ended ${dispatched.status}; its cost stays UNKNOWN and is not resent`);
    const result = this.results.get(operation.id);
    ensure(result && result.text.trim(), 'PLANNING_RESPONSE_MISSING', `Planner operation succeeded without content (finish=${result?.finish ?? 'unknown'}): a reasoning model can spend the whole output budget on hidden reasoning`);
    return {
      text: result.text, provider: this.deps.providerId, model: this.deps.modelId,
      usage: result.usage, usageSource: result.usage ? 'PROVIDER_RESPONSE' : 'UNAVAILABLE',
    };
  }
}
