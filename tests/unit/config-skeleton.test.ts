import assert from 'node:assert/strict';
import test from 'node:test';
import { configSkeleton } from '../../src/agentflow/config.js';

test('install-G: the skeleton points dsh.executable at the running Node, not a guessed drive', () => {
  const config = configSkeleton();
  assert.equal(
    config.dsh.executable, process.execPath,
    'dsh.executable must default to the Node that runs agentflow; a hard-coded C:\\Program Files path breaks installs whose Node lives elsewhere',
  );
  assert.ok(process.execPath.length > 0);
});