import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { DeepSeekHarnessAdapter } from './infrastructure/adapters/deepseek-harness/adapter.js';
import { createDshAcpPeer, DshRuntimeConfigSchema, probeDshVersion } from './infrastructure/adapters/deepseek-harness/runtime.js';
import { runtime } from './infrastructure/runtime.js';
import type { AgentProfile } from './domain/agents/models.js';
import { DshCredentialConfigSchema, admitDshModel } from './domain/agents/provider-admission.js';
import { admitCredentialForRuntime, auditProviderCallPath } from './application/agents/provider-admission.js';

const Input = z.strictObject({
  runtime: DshRuntimeConfigSchema,
  workspace: z.string().min(1),
  model: z.string().min(1).optional(),
  admissionModel: z.strictObject({ provider: z.string().min(1), model: z.string().min(1), opaque: z.string().min(1) }).optional(),
  credential: DshCredentialConfigSchema.optional(),
  requestMs: z.number().int().min(100).max(3600000).default(30000),
});

const file = process.argv[2];
if (!file) {
  console.error('Usage: node dist/src/dsh-live-preflight.js <runtime-config.json>');
  process.exitCode = 1;
} else {
  try {
    const input = Input.parse(JSON.parse(readFileSync(resolve(file), 'utf8')) as unknown);
    if (!existsSync(input.workspace) || !isAbsolute(input.workspace))
      throw new Error('Workspace must be an existing absolute directory');
    const { version, inventory } = await probeDshVersion(input.runtime);
    const credential = input.credential ? admitCredentialForRuntime({ runtime: input.runtime, credential: input.credential, env: process.env }) : null;
    const peer = await createDshAcpPeer(input.runtime, { cwd: input.workspace, ...(credential?.env ? { credential: credential.env } : {}) });
    const adapter = new DeepSeekHarnessAdapter(peer, runtime, input.requestMs, 'REAL_DSH'), profile = {
      agentPreset: null,
      defaultModel: input.model ?? null,
      timeoutPolicy: { requestMs: input.requestMs, cancelMs: 5000 },
    } as unknown as AgentProfile;
    await adapter.initialize();
    const created = await adapter.createSession({ cwd: input.workspace, profile });
    const modelAdmission = input.admissionModel ? admitDshModel(created.configuration, { provider: input.admissionModel.provider, model: input.admissionModel.model, approved_model_value: input.admissionModel.opaque }) : null;
    const providerCallPath = input.admissionModel ? auditProviderCallPath({ provider: input.admissionModel.provider, model: input.admissionModel.model, credential: input.credential ?? DshCredentialConfigSchema.parse({ route: 'API_KEY_ENV', reference: 'DEEPSEEK_API_KEY', account_login_attested: false }) }) : null;
    const open = await adapter.getSession(created.externalSessionId);
    const closed = await adapter.closeSession(created.externalSessionId);
    const resumed = await adapter.resumeSession({ externalSessionId: created.externalSessionId, cwd: input.workspace, profile });
    const resumedClose = await adapter.closeSession(resumed.externalSessionId);
    const probed = await adapter.probeSession?.(created.externalSessionId, new AbortController().signal);
    const result = {
      runtime: {
        dshVersion: version,
        protocolAgentInfo: adapter.runtimeInfo,
        node: inventory.node,
        entry: inventory.entry,
        entrySha256: inventory.entrySha256,
        dshHome: inventory.dshHome,
        profile: inventory.profile,
        permissionMode: inventory.permissionMode,
      },
      capabilityMatrix: adapter.describeCapabilities().map(c => ({ name: c.name, support: c.support, runtimeVerified: c.runtimeVerified, evidenceSource: c.evidenceSource, limitations: c.limitations })),
      contextProtocol: adapter.contextProtocol,
      usageObservability: adapter.usageObservability,
      credentialAdmission: credential?.admission ?? null,
      modelAdmission,
      providerCallPath,
      sessionLifecycle: { sessionId: created.externalSessionId, created: true, statusWhileOpen: open.status, closeConfirmed: closed.confirmed, resumeConfirmed: resumed.externalSessionId === created.externalSessionId, resumedCloseConfirmed: resumedClose.confirmed, probeAfterClose: probed?.status ?? null, probeSource: probed?.source ?? null, configuration: created.configuration },
      providerRequest: { sent: false, reason: 'Preflight never sends a prompt and cannot create model cost' },
      billing: { status: 'UNKNOWN', settled: false, reason: 'ACP usage_update is context occupancy only; no provider request id or billable tokens' },
    };
    console.log(JSON.stringify(result, null, 2));
    adapter.dispose();
    peer.close();
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
