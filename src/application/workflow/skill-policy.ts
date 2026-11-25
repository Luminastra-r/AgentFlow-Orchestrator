import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { parse as parseYaml } from 'yaml';
import { RoleAction, RoleType, type RoleScope } from '../../domain/role-context.js';
import type { RolePermissionService } from '../roles/role-service.js';
import type { ContextAssembler } from '../context/assembler.js';

/** A policy pins local bytes; it does not install or execute a skill. */
export const SkillWorkflowSchema = z.strictObject({
  skill_id: z.string().min(1), source: z.string().min(1), version: z.string().min(1),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/), local_path: z.string().min(1),
  supported_roles: z.array(RoleType).min(1), actions: z.array(RoleAction), tools: z.array(z.string().min(1)),
  input_contract: z.array(z.string().min(1)).min(1), output_contract: z.array(z.string().min(1)).min(1),
  evidence_requirements: z.array(z.string().min(1)).min(1), approval_requirement: z.string().min(1).nullable(),
  model_invocation: z.enum(['ALLOWED', 'DISABLED']),
});
export type SkillWorkflow = z.infer<typeof SkillWorkflowSchema>;
export interface SkillCheckInput { policy: SkillWorkflow; role_contract_id: string; scope: RoleScope; context_package_id: string; invocation: 'MODEL' | 'USER'; paths?: Partial<Record<z.infer<typeof RoleAction>, string>> }

/** Authorization and context are rechecked on every admission; approvals are resolved by the host. */
export class SkillWorkflowPolicy {
  constructor(readonly permissions: RolePermissionService, readonly assembler: ContextAssembler,
    readonly approval: (requirement: string, scope: RoleScope) => boolean = () => false,
    readonly resolvePolicy: (skillId: string, scope: RoleScope) => SkillWorkflow | null = () => null) {}
  check(input: SkillCheckInput): { status: 'ALLOWED' | 'DENIED' | 'MISSING'; reasons: string[] } {
    try {
      const p = SkillWorkflowSchema.parse(input.policy);
      const trusted = this.resolvePolicy(p.skill_id,input.scope);
      if (!trusted || !isDeepStrictEqual(SkillWorkflowSchema.parse(trusted),p)) throw Error('Policy not approved for scope');
      const role = this.permissions.require({role_contract_id:input.role_contract_id,scope:input.scope,action:'READ_PROJECT_CONTEXT'});
      if (!p.supported_roles.includes(role.role_type)) throw Error('Role not permitted by policy');
      const pkg = this.assembler.validateCurrent(input.context_package_id,input.scope);
      if (pkg.role_contract_id !== role.id) throw Error('Context role mismatch');
      for (const action of p.actions) this.permissions.require({role_contract_id:role.id,scope:input.scope,action,...(input.paths?.[action] ? {path:input.paths[action]} : {}), ...(action === 'EXECUTE_TESTS' && p.tools.length === 1 ? {tool:p.tools[0]} : {})});
      for (const tool of p.tools) this.permissions.require({role_contract_id:role.id,scope:input.scope,action:'READ_PROJECT_CONTEXT',tool});
      if (p.approval_requirement && !this.approval(p.approval_requirement,input.scope)) throw Error('Approval required');
      let bytes: Buffer;
      try { bytes = readFileSync(p.local_path); } catch { return {status:'MISSING',reasons:['Skill file unavailable']}; }
      if (createHash('sha256').update(bytes).digest('hex') !== p.content_hash) throw Error('Skill hash mismatch');
      const match = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(bytes.toString('utf8'));
      if (!match) throw Error('Skill frontmatter missing');
      const metadata: unknown = parseYaml(match[1]!);
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw Error('Invalid skill frontmatter');
      const disabled = (metadata as Record<string, unknown>)['disable-model-invocation'];
      if (disabled !== undefined && typeof disabled !== 'boolean') throw Error('Invalid model invocation metadata');
      if (disabled === true && p.model_invocation !== 'DISABLED') throw Error('Policy weakens source invocation restriction');
      if (input.invocation === 'MODEL' && (disabled === true || p.model_invocation === 'DISABLED')) throw Error('Model invocation disabled');
      return {status:'ALLOWED',reasons:[]};
    } catch (error) { return {status:'DENIED',reasons:[error instanceof Error ? error.message : 'Policy invalid']}; }
  }
}
