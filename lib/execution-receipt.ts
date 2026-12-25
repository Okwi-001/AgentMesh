import {
  AuditArtifactSchema,
  type CoordinationEvent,
  type ExecutionResult,
} from "@/lib/types";

/** Build the stored receipt from an execution.confirmed event. */
export function receiptFromEvent(event: CoordinationEvent): ExecutionResult {
  const data = event.data ?? {};
  // Older events have no artifact. A malformed one is not evidence, so drop it
  // instead of losing the rest of the receipt.
  const artifact = AuditArtifactSchema.safeParse(data.auditArtifact);
  return {
    taskId: event.taskId,
    operationId: (data.operationId as string | undefined) ?? "stellar-payment",
    txHash: data.txHash as string | undefined,
    ledger: data.ledger as number | undefined,
    feeCharged: data.feeCharged as string | undefined,
    status: "succeeded",
    logs: (data.logs as string[] | undefined) ?? [],
    chain: "stellar-testnet",
    startedAt: event.timestamp,
    completedAt: event.timestamp,
    ...(artifact.success ? { auditArtifact: artifact.data } : {}),
  };
}
