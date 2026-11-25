import { z } from 'zod';
import { Text } from '../domain/models.js';
import { ReconciliationOutcome, UsageSchema } from '../domain/execution/models.js';
export interface OperationRequest {
    operationId: string;
    idempotencyKey: string;
    requestFingerprint: string;
    operationType: string;
    payload: unknown;
}
export const OperationResponseSchema = z.strictObject({ status: z.enum(['ACKNOWLEDGED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN']), externalOperationId: Text.nullable(), usage: UsageSchema.nullable(), detail: Text });
export type OperationResponse = z.infer<typeof OperationResponseSchema>;
export const QueryResponseSchema = z.strictObject({ outcome: ReconciliationOutcome, externalOperationId: Text.nullable(), usage: UsageSchema.nullable(), detail: Text });
export type QueryResponse = z.infer<typeof QueryResponseSchema>;
export interface OperationAdapter {
    readonly securityManagedSend?:boolean;
    readonly id: string;
    readonly provider: string;
    readonly capabilities: {
        readonly idempotentSubmit: boolean;
        readonly query: boolean;
    };
    submit(request: OperationRequest): OperationResponse | Promise<OperationResponse>;
    query(request: Omit<OperationRequest, 'payload'> & {
        externalOperationId: string | null;
    }): QueryResponse | Promise<QueryResponse>;
    cancel(attemptId: string): {
        isolated: boolean;
        detail: string;
    } | Promise<{
        isolated: boolean;
        detail: string;
    }>;
}
