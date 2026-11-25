import { ensure } from '../errors.js';
import type { AttemptStatus, OperationStatus, PricingSnapshot, Usage } from './models.js';
export const attemptTransitions: Readonly<Record<AttemptStatus, readonly AttemptStatus[]>> = {
    CREATED: ['PREPARING', 'CANCELLED', 'INTERRUPTED'], PREPARING: ['DISPATCHING', 'FAILED', 'CANCELLED', 'INTERRUPTED'], DISPATCHING: ['RUNNING', 'UNKNOWN', 'FAILED', 'INTERRUPTED', 'CANCELLED'],
    RUNNING: ['SUCCEEDED', 'FAILED', 'UNKNOWN', 'INTERRUPTED', 'CANCELLED'], UNKNOWN: ['RUNNING', 'FAILED', 'INTERRUPTED', 'CANCELLED'], INTERRUPTED: [], SUCCEEDED: [], FAILED: [], CANCELLED: [],
};
export const operationTransitions: Readonly<Record<OperationStatus, readonly OperationStatus[]>> = {
    PREPARED: ['DISPATCHING', 'CANCELLED'], DISPATCHING: ['ACKNOWLEDGED', 'UNKNOWN'], ACKNOWLEDGED: ['RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'],
    RUNNING: ['SUCCEEDED', 'FAILED', 'UNKNOWN'], UNKNOWN: ['RECONCILING', 'PREPARED', 'MANUAL_REVIEW'], RECONCILING: ['SUCCEEDED', 'FAILED', 'PREPARED', 'UNKNOWN', 'MANUAL_REVIEW'],
    MANUAL_REVIEW: ['RECONCILING', 'PREPARED'], FAILED: ['PREPARED'], SUCCEEDED: [], CANCELLED: [],
};
export function assertAttemptTransition(from: AttemptStatus, to: AttemptStatus): void { ensure(attemptTransitions[from].includes(to), 'INVALID_ATTEMPT_TRANSITION', `${from} -> ${to} forbidden`); }
export function assertOperationTransition(from: OperationStatus, to: OperationStatus): void { ensure(operationTransitions[from].includes(to), 'INVALID_OPERATION_TRANSITION', `${from} -> ${to} forbidden`); }
export function safeUnits(value: bigint): number { ensure(value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER), 'MONEY_OVERFLOW', 'Amount is outside safe integer range'); return Number(value); }
export function priceUsage(p: PricingSnapshot, u: Usage): number {
    const cost = BigInt(u.inputTokens - u.cachedTokens) * BigInt(p.inputPrice) + BigInt(u.cachedTokens) * BigInt(p.cachedInputPrice) + BigInt(u.outputTokens) * BigInt(p.outputPrice);
    return safeUnits((cost + BigInt(p.tokensPerPriceUnit) - 1n) / BigInt(p.tokensPerPriceUnit));
}
