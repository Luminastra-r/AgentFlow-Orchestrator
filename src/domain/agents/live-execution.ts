import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { Id, Key, Text, Utc } from '../models.js';
import { admitPatch, patchAdmissionReason } from './patch-admission.js';

/** Explicit human-issued authority for a bounded real DSH canary. */
export const LiveExecutionMode = z.enum(['READ_ONLY', 'CONTROLLED_WRITE']);

/**
 * A loopback-only execution channel. It is structurally separate from paid
 * billing: it can never carry a paid credential reference, and the host
 * verifies the actual ACP overlay before any prompt is sent.
 */
export const LocalProviderTestScopeSchema = z.strictObject({
  base_url: z.string().min(1),
  provider: Text,
  model: Text,
  credential_reference: z.literal('AGENTFLOW_LOCAL_TEST_KEY'),
  patch_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  max_provider_requests_per_prompt: z.number().int().min(1).max(64),
});
export type LocalProviderTestScope = z.infer<typeof LocalProviderTestScopeSchema>;

/** A public free-tier OpenAI-compatible route. It is explicitly not a paid
 * channel and must carry a human free-tier attestation and a concurrency limit. */
export const FreeProviderTestScopeSchema = z.strictObject({
  base_url: z.string().min(1),
  provider: Text,
  model: Text,
  credential_reference: Key,
  patch_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  max_provider_requests_per_prompt: z.number().int().min(1).max(64),
  concurrency_limit: z.number().int().min(1).max(3),
  free_tier_attestation_reference: Text,
});
export type FreeProviderTestScope = z.infer<typeof FreeProviderTestScopeSchema>;

export const LiveDshAuthorizationSchema = z.strictObject({
  authorization_id: Key,
  project_id: Id,
  approved_provider: Text,
  approved_model: Text,
  /** Exact opaque value advertised by the DSH session's model config option. */
  approved_model_value: Text,
  mode: LiveExecutionMode,
  allowed_tools: z.array(Key).min(1).max(64),
  allowed_paths: z.array(z.string().min(1)).min(1).max(32),
  /** Workspace-relative files the approved Task may modify. A write or patch
   * outside this list is rejected before any side effect. */
  allowed_write_paths: z.array(z.string().min(1).max(512)).max(64).optional(),
  allowed_create_paths: z.array(z.string().min(1).max(512)).max(64).optional(),
  allowed_commands: z.array(Text).max(32).default([]),
  allow_network: z.boolean().default(false),
  workspace_alias: Key,
  /** Additional approved worktree aliases for one multi-Task authorization. */
  workspace_aliases: z.array(Key).min(1).max(16).optional(),
  max_live_calls: z.number().int().min(1).max(100000),
  max_estimated_units: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  external_account_limit_reference: Text,
  approved_by: Text,
  expires_at: Utc,
  /** Omission means the paid-provider path; a local test is never implicit. */
  execution_channel: z.enum(['PAID_PROVIDER', 'LOCAL_PROVIDER_TEST', 'FREE_PROVIDER_TEST']).optional(),
  local_provider_test: LocalProviderTestScopeSchema.optional(),
  free_provider_test: FreeProviderTestScopeSchema.optional(),
});
export type LiveDshAuthorization = z.infer<typeof LiveDshAuthorizationSchema>;

function isLoopbackHttp(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.port.length > 0 && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  }
  catch {
    return false;
  }
}

function isHttps(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0 && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  }
  catch {
    return false;
  }
}

export function validateLiveAuthorization(raw: unknown, now: string) {
  const authorization = LiveDshAuthorizationSchema.parse(raw);
  ensureLive(authorization.expires_at > now, 'LIVE_AUTHORIZATION_EXPIRED', 'Live authorization has expired');
  for (const path of authorization.allowed_paths)
    ensureLive(isAbsolute(path), 'LIVE_AUTHORIZATION_PATH', 'Allowed paths must be absolute');
  for (const command of authorization.allowed_commands)
    ensureLive(command !== '*' && command.length > 0 && !/[\0\r\n]/.test(command), 'LIVE_AUTHORIZATION_COMMAND', 'Wildcard or multiline command grants are not accepted');
  for (const path of authorization.allowed_write_paths ?? [])
    ensureLive(!isAbsolute(path) && !/^[a-zA-Z]:/.test(path) && !path.split(/[\\/]/).includes('..'), 'LIVE_AUTHORIZATION_WRITE_PATH', 'Approved write paths must be workspace-relative');
  ensureLive(new Set(authorization.allowed_paths.map(p => resolve(p).toLowerCase())).size === authorization.allowed_paths.length, 'LIVE_AUTHORIZATION_PATH', 'Allowed paths must be unique');
  if (authorization.workspace_aliases) {
    ensureLive(new Set(authorization.workspace_aliases).size === authorization.workspace_aliases.length, 'LIVE_AUTHORIZATION_WORKSPACE', 'Workspace aliases must be unique');
    ensureLive(authorization.workspace_aliases.includes(authorization.workspace_alias), 'LIVE_AUTHORIZATION_WORKSPACE', 'Workspace aliases must include the primary alias');
  }
  const channel = authorization.execution_channel ?? 'PAID_PROVIDER';
  if (channel === 'LOCAL_PROVIDER_TEST') {
    ensureLive(authorization.local_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A local test channel requires its loopback provider scope');
    ensureLive(!authorization.free_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A free provider scope requires the FREE_PROVIDER_TEST channel');
    const scope = authorization.local_provider_test;
    ensureLive(isLoopbackHttp(scope.base_url), 'LIVE_AUTHORIZATION_CHANNEL', 'Local provider base URL must be plain HTTP on 127.0.0.1');
    ensureLive(scope.provider === authorization.approved_provider && scope.model === authorization.approved_model, 'LIVE_AUTHORIZATION_CHANNEL', 'Local provider differs from the approved provider/model');
    ensureLive(!authorization.allow_network, 'LIVE_AUTHORIZATION_CHANNEL', 'A local test channel must not allow network access');
  }
  else if (channel === 'FREE_PROVIDER_TEST') {
    ensureLive(authorization.free_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A free test channel requires its free provider scope');
    ensureLive(!authorization.local_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A loopback provider scope requires the LOCAL_PROVIDER_TEST channel');
    const scope = authorization.free_provider_test;
    ensureLive(isHttps(scope.base_url), 'LIVE_AUTHORIZATION_CHANNEL', 'Free provider base URL must be plain HTTPS');
    ensureLive(scope.provider === authorization.approved_provider && scope.model === authorization.approved_model, 'LIVE_AUTHORIZATION_CHANNEL', 'Free provider differs from the approved provider/model');
    ensureLive(scope.concurrency_limit <= 3, 'LIVE_AUTHORIZATION_CHANNEL', 'Free provider concurrency must not exceed three');
    ensureLive(scope.free_tier_attestation_reference.length > 0, 'LIVE_AUTHORIZATION_CHANNEL', 'Free provider requires a free-tier attestation reference');
    ensureLive(!authorization.allow_network, 'LIVE_AUTHORIZATION_CHANNEL', 'A free provider test must not allow agent network tools');
  }
  else {
    ensureLive(!authorization.local_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A loopback provider scope requires the LOCAL_PROVIDER_TEST channel');
    ensureLive(!authorization.free_provider_test, 'LIVE_AUTHORIZATION_CHANNEL', 'A free provider scope requires the FREE_PROVIDER_TEST channel');
  }
  return authorization;
}

function ensureLive(condition: unknown, code: string, message: string): asserts condition {
  if (!condition)
    throw Object.assign(new Error(message), { name: 'LiveAuthorizationError', code });
}

export const DshToolKind = z.enum(['READ_FILE', 'WRITE_FILE', 'EXECUTE_COMMAND', 'NETWORK', 'MCP', 'UNKNOWN']);
export type DshToolKind = z.infer<typeof DshToolKind>;

export const DshPermissionDecisionSchema = z.strictObject({
  tool_call_id: Text,
  tool_name: Text.nullable(),
  tool_kind: DshToolKind,
  outcome: z.enum(['allow_once', 'reject_once']),
  reason: Text,
  path: Text.nullable(),
  command: Text.nullable(),
  authorization_id: Key,
});
export type DshPermissionDecision = z.infer<typeof DshPermissionDecisionSchema>;

const readTools = new Set(['read', 'read_image', 'glob', 'grep', 'list', 'search']);
const writeTools = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'str_replace_based_edit_tool']);
const executeTools = new Set(['pwsh', 'bash', 'shell', 'terminal', 'run_command']);
const networkTools = new Set(['web', 'web_search', 'web_fetch', 'fetch', 'browser', 'browser_use']);

export function classifyDshTool(title: string): DshToolKind {
  const name = title.trim().toLowerCase();
  if (!name)
    return 'UNKNOWN';
  if (readTools.has(name))
    return 'READ_FILE';
  if (writeTools.has(name))
    return 'WRITE_FILE';
  if (executeTools.has(name))
    return 'EXECUTE_COMMAND';
  if (networkTools.has(name))
    return 'NETWORK';
  if (/^mcp[_-]?/.test(name) || name.includes('mcp__'))
    return 'MCP';
  return 'UNKNOWN';
}

function canonicalPath(path: string): string {
  if (existsSync(path))
    return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : resolve(canonicalPath(parent), relative(parent, path));
}

function isInside(root: string, path: string): boolean {
  const canonicalRoot = canonicalPath(resolve(root)), candidate = canonicalPath(resolve(path));
  const rel = relative(canonicalRoot, candidate).toLowerCase();
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function declaredPath(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))
    return undefined;
  const record = rawInput as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'filePath', 'file', 'target', 'cwd', 'workdir', 'working_directory']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim())
      return value;
  }
  return undefined;
}

function declaredCommand(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput))
    return undefined;
  const record = rawInput as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'script']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim())
      return value;
  }
  return undefined;
}

/**
 * Pure fail-closed decision for one ACP permission prompt. Unknown tool, missing
 * metadata, path escape or unlisted command always rejects.
 */
export function decideDshPermission(input: {
  authorization: LiveDshAuthorization;
  workspaceRoot: string;
  toolCallId: string;
  observed: { title?: string; rawInput?: unknown } | null;
}): DshPermissionDecision {
  const authorization = input.authorization;
  const title = input.observed?.title ?? null;
  const kind = title ? classifyDshTool(title) : 'UNKNOWN';
  const reject = (reason: string, path: string | null = null, command: string | null = null): DshPermissionDecision => ({
    tool_call_id: input.toolCallId, tool_name: title, tool_kind: kind, outcome: 'reject_once', reason, path, command, authorization_id: authorization.authorization_id,
  });
  if (!title || !input.observed)
    return reject('No observed tool metadata for the permission request');
  const normalized = title.trim().toLowerCase();
  if (!authorization.allowed_tools.map(t => t.toLowerCase()).includes(normalized))
    return reject(`Tool ${normalized} is outside the approved tool list`);
  if (kind === 'UNKNOWN' || kind === 'MCP')
    return reject('Unknown or MCP tool is never auto-approved');
  if (kind === 'NETWORK' && !authorization.allow_network)
    return reject('Network access is disabled for this live authorization');
  if (kind === 'READ_FILE') {
    const path = declaredPath(input.observed.rawInput);
    if (path) {
      const candidate = isAbsolute(path) ? path : resolve(input.workspaceRoot, path);
      if (!authorization.allowed_paths.some(root => isInside(root, candidate)) || !isInside(input.workspaceRoot, candidate))
        return reject('Read path is outside the approved workspace', path);
    }
    return { tool_call_id: input.toolCallId, tool_name: title, tool_kind: kind, outcome: 'allow_once', reason: 'Read tool inside authorized workspace', path: path ?? input.workspaceRoot, command: null, authorization_id: authorization.authorization_id };
  }
  if (kind === 'WRITE_FILE') {
    if (authorization.mode !== 'CONTROLLED_WRITE')
      return reject('Read-only authorization forbids writes');
    // apply_patch discloses every target inside its patch grammar, not through a
    // top-level path field. The whole patch is admitted before any side effect.
    if (normalized === 'apply_patch') {
      const raw = input.observed.rawInput;
      const patch = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).input : undefined;
      if (typeof patch !== 'string' || !patch.trim())
        return reject('apply_patch did not disclose its patch input');
      const admission = admitPatch({ patch, workspaceRoot: input.workspaceRoot,
        allowedWritePaths: authorization.allowed_write_paths, allowedCreatePaths: authorization.allowed_create_paths });
      if (!admission.ok)
        return reject(`Patch rejected before any change: ${patchAdmissionReason(admission)}`, admission.reason, null);
      return {
        tool_call_id: input.toolCallId, tool_name: title, tool_kind: kind, outcome: 'allow_once',
        reason: `Approved patch for ${admission.operations.length} operation(s) inside approved output files`,
        path: admission.operations[0]!.path, command: null, authorization_id: authorization.authorization_id,
      };
    }
    const path = declaredPath(input.observed.rawInput);
    if (!path)
      return reject('Write tool did not disclose its target path');
    const candidate = isAbsolute(path) ? path : resolve(input.workspaceRoot, path);
    if (!authorization.allowed_paths.some(root => isInside(root, candidate)) || !isInside(input.workspaceRoot, candidate))
      return reject('Write path is outside the approved workspace', path);
    if (authorization.allowed_write_paths && !authorization.allowed_write_paths.some(allowed => resolve(input.workspaceRoot, allowed).toLowerCase() === candidate.toLowerCase()))
      return reject('Write path is outside the approved output files', path);
    return { tool_call_id: input.toolCallId, tool_name: title, tool_kind: kind, outcome: 'allow_once', reason: 'Write tool inside approved path', path, command: null, authorization_id: authorization.authorization_id };
  }
  if (kind === 'EXECUTE_COMMAND') {
    if (authorization.mode !== 'CONTROLLED_WRITE')
      return reject('Read-only authorization forbids command execution');
    const command = declaredCommand(input.observed.rawInput);
    if (!command)
      return reject('Command tool did not disclose its command');
    if (!authorization.allowed_commands.includes(command))
      return reject('Command is not in the approved exact-command list', null, command);
    const path = declaredPath(input.observed.rawInput);
    if (path) {
      const candidate = isAbsolute(path) ? path : resolve(input.workspaceRoot, path);
      if (!isInside(input.workspaceRoot, candidate))
        return reject('Command workdir is outside the approved workspace', path, command);
    }
    return { tool_call_id: input.toolCallId, tool_name: title, tool_kind: kind, outcome: 'allow_once', reason: 'Exact approved command inside authorized workspace', path: path ?? input.workspaceRoot, command, authorization_id: authorization.authorization_id };
  }
  return reject('Tool kind has no approved live policy');
}

export function liveAuthorizationDigest(authorization: LiveDshAuthorization): string {
  return createHash('sha256').update(JSON.stringify(authorization)).digest('hex');
}

export function parseDshModelValue(value: string): { provider: string; model: string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string')
      return { provider: parsed[0], model: parsed[1] };
  }
  catch { /* Opaque non-JSON values remain opaque. */ }
  return null;
}

/** Stable project-scoped key for the durable live-call counter. */
export function liveCallReceiptKey(projectId: string, operationId: string): string {
  return `live-agent-call/${Id.parse(projectId)}/${Id.parse(operationId)}`;
}
