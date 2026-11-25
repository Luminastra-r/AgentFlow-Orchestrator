import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { activeFixture } from '../fixtures/helpers.js';
import { RuntimeSecurity } from '../../src/application/security/runtime-security.js';

test('durable host control blocks new work and the CLI pause/resume/status round-trip persists it', t => {
  const f = activeFixture(t), security = new RuntimeSecurity(f.db), projectId = f.project.id;
  assert.equal(security.hostControl(projectId), undefined);
  assert.equal(security.check(projectId, 'HOST_PAUSE').allowed, true);
  security.requestHostControl(projectId, 'PAUSE_REQUESTED', 'phase4d-owner', 'planned pause');
  assert.equal(security.check(projectId, 'HOST_PAUSE').allowed, false);
  assert.equal(security.check(projectId, 'HOST_PAUSE').status, 'PAUSE_REQUESTED');
  security.requestHostControl(projectId, 'RESUMED', 'phase4d-owner');
  assert.equal(security.check(projectId, 'HOST_PAUSE').allowed, true);
  security.requestHostControl(projectId, 'STOP_REQUESTED', 'phase4d-owner');
  assert.equal(security.check(projectId, 'HOST_PAUSE').allowed, false);
  security.requestHostControl(projectId, 'RESUMED', 'phase4d-owner');

  const cli = (...args: string[]): Record<string, unknown> => JSON.parse(execFileSync(process.execPath, ['dist/src/night-cli.js', f.path, projectId, ...args, '--actor', 'phase4d-test'], { encoding: 'utf8', timeout: 30000, windowsHide: true })) as Record<string, unknown>;
  assert.equal(cli('status').control && (cli('status').control as { action: string }).action, 'RESUMED');
  assert.equal((cli('pause', '--reason', 'cli pause').control as { action: string }).action, 'PAUSE_REQUESTED');
  assert.equal((cli('status').control as { action: string }).action, 'PAUSE_REQUESTED');
  assert.equal((cli('resume', '--reason', 'cli resume').control as { action: string }).action, 'RESUMED');
  assert.equal(security.hostControl(projectId)?.action, 'RESUMED');
  assert.ok((cli('tasks') as unknown as unknown[]).length >= 1);
  const costs = cli('costs') as { pricingSource: string };
  assert.match(costs.pricingSource, /NO_PROVIDER_INVOICE_RECONCILIATION/);
});
