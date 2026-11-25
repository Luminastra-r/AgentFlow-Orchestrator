import test from 'node:test';
import assert from 'node:assert/strict';
import { AttemptStatus, OperationStatus, assertAttemptTransition, assertOperationTransition } from '../../src/index.js';
// Independent expected policy: these assertions must fail when implementation
// adds an unsafe edge. Never derive expected results from the transition map.
const allowedAttempt: Readonly<Record<AttemptStatus, string>> = { CREATED: 'PREPARING CANCELLED INTERRUPTED', PREPARING: 'DISPATCHING FAILED CANCELLED INTERRUPTED', DISPATCHING: 'RUNNING UNKNOWN FAILED INTERRUPTED CANCELLED', RUNNING: 'SUCCEEDED FAILED UNKNOWN INTERRUPTED CANCELLED', UNKNOWN: 'RUNNING FAILED INTERRUPTED CANCELLED', INTERRUPTED: '', SUCCEEDED: '', FAILED: '', CANCELLED: '' };
const allowedOperation: Readonly<Record<OperationStatus, string>> = { PREPARED: 'DISPATCHING CANCELLED', DISPATCHING: 'ACKNOWLEDGED UNKNOWN', ACKNOWLEDGED: 'RUNNING SUCCEEDED FAILED UNKNOWN', RUNNING: 'SUCCEEDED FAILED UNKNOWN', UNKNOWN: 'RECONCILING PREPARED MANUAL_REVIEW', RECONCILING: 'SUCCEEDED FAILED PREPARED UNKNOWN MANUAL_REVIEW', MANUAL_REVIEW: 'RECONCILING PREPARED', FAILED: 'PREPARED', SUCCEEDED: '', CANCELLED: '' };
const attempts = AttemptStatus.options, operations = OperationStatus.options;
for (const from of attempts)
    for (const to of attempts)
        test(`Attempt ${from} -> ${to}`, () => {
            if (allowedAttempt[from].split(' ').includes(to))
                assert.doesNotThrow(() => assertAttemptTransition(from, to));
            else
                assert.throws(() => assertAttemptTransition(from, to));
        });
for (const from of operations)
    for (const to of operations)
        test(`Operation ${from} -> ${to}`, () => {
            if (allowedOperation[from].split(' ').includes(to))
                assert.doesNotThrow(() => assertOperationTransition(from, to));
            else
                assert.throws(() => assertOperationTransition(from, to));
        });
