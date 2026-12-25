import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAuditArtifact } from "@/lib/stellar/audit";
import type { CoordinationEvent } from "@/lib/types";
import { receiptFromEvent } from "./execution-receipt";

const artifact = createAuditArtifact(Buffer.from('{"taskId":"t1"}'));

function confirmed(taskId: string, data: Record<string, unknown>): CoordinationEvent {
  return {
    id: "evt",
    taskId,
    type: "execution.confirmed",
    layer: "stellar",
    timestamp: "2026-12-13T10:20:30.456Z",
    data: { operationId: "audit.t1", txHash: "ab", ledger: 7, feeCharged: "400", ...data },
  };
}

test("a receipt keeps the artifact and tolerates older or malformed events", () => {
  assert.deepEqual(receiptFromEvent(confirmed("t1", { auditArtifact: artifact })).auditArtifact, artifact);
  for (const data of [{}, { auditArtifact: { ...artifact, version: 9 } }]) {
    const receipt = receiptFromEvent(confirmed("t1", data));
    assert.equal(receipt.txHash, "ab");
    assert.ok(!("auditArtifact" in receipt));
  }
});

test("an event posted by the AXL executor stores the artifact with the receipt", async (t) => {
  // The file store resolves its path from the working directory at import time.
  const cwd = process.cwd();
  const dir = mkdtempSync(path.join(tmpdir(), "agentmesh-store-"));
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const { POST } = await import("@/app/api/events/route");
  process.chdir(dir);
  const store = await import("@/lib/store/tasks");

  const task = store.createTask({
    title: "Test task",
    prompt: "Private prompt text",
    category: "execution-request",
  });
  const response = await POST(
    new Request("http://localhost/api/events", {
      method: "POST",
      body: JSON.stringify(confirmed(task.id, { auditArtifact: artifact })),
    })
  );
  assert.equal(response.status, 201);
  assert.deepEqual(store.getTask(task.id)?.execution?.auditArtifact, artifact);
});
