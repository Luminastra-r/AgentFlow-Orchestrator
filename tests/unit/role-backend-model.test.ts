import assert from 'node:assert/strict';
import test from 'node:test';
import { agentProfileModel } from '../../src/application/roles/role-service.js';

/** The Agent Profile stores the opaque ACP model value, the Model Registry stores
 * the plain model id. Comparing the raw strings made every Builder handoff fail
 * with ROLE_BACKEND_MODEL_MISMATCH even though both named the same model. */
test('6D-1: an opaque ACP model value is compared by its decoded provider and model', () => {
  assert.deepEqual(agentProfileModel('["modelscope","Qwen/Qwen3.5-397B-A17B"]'), { provider: 'modelscope', model: 'Qwen/Qwen3.5-397B-A17B' });
  assert.deepEqual(agentProfileModel('["deepseek","deepseek-chat"]'), { provider: 'deepseek', model: 'deepseek-chat' });
});

test('6D-2: a plain model id stays a plain model id', () => {
  assert.deepEqual(agentProfileModel('gpt-4o-mini'), { provider: null, model: 'gpt-4o-mini' });
  assert.deepEqual(agentProfileModel('[]'), { provider: null, model: '[]' });
  assert.deepEqual(agentProfileModel(null), { provider: null, model: null });
});
