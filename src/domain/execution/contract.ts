import { z } from 'zod';
const OperationKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
export const ExecutionContractSchema = z.strictObject({
    expectedOperationTypes: z.array(OperationKey), requiredOperationTypes: z.array(OperationKey), minimumSuccessfulOperations: z.record(OperationKey, z.number().int().nonnegative()),
    maximumOperationCount: z.number().int().nonnegative().optional(), requiredEvidenceTypes: z.array(OperationKey), expectedOutputCount: z.number().int().nonnegative().optional(),
    completionConditions: z.strictObject({ requireTests: z.boolean(), requireInputOutputMapping: z.boolean(), requireSettledCosts: z.boolean() }),
    inputManifest: z.array(z.strictObject({ id: OperationKey, contentHash: z.string().regex(/^[a-f0-9]{64}$/) })).optional(),
    processingCounts: z.strictObject({ files: z.number().int().nonnegative(), segments: z.number().int().nonnegative(), fragments: z.number().int().nonnegative() }).optional(),
}).superRefine((c, ctx) => {
    for (const type of [...c.requiredOperationTypes, ...Object.keys(c.minimumSuccessfulOperations)])
        if (!c.expectedOperationTypes.includes(type))
            ctx.addIssue({ code: 'custom', message: `Required operation ${type} must be expected` });
});
export type ExecutionContract = z.infer<typeof ExecutionContractSchema>;
