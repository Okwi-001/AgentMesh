import { createHash } from "node:crypto";

// Keep all Stellar data names below 64 bytes, including the longest suffix.
export function taskAuditNamespace(taskId: string): string {
  return `audit.v1.${createHash("sha256").update(taskId).digest("hex").slice(0, 32)}`;
}

export function sanitizeTaskId(taskId: string): string {
  return taskId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "task";
}

/** Account data entries written by every settlement, keyed by their purpose. */
export function auditEntryNames(taskId: string) {
  const auditKey = taskAuditNamespace(taskId);
  return {
    auditKey,
    digest: `${auditKey}.sha256`,
    risk: `${auditKey}.risk`,
    agents: `${auditKey}.agents`,
  };
}

/**
 * Audit artifacts: the exact bytes whose SHA-256 digest is written to Stellar.
 *
 * This module is offline by design. It must not import the Stellar SDK or read
 * configuration, so an exported artifact can be checked without network access.
 */

import { AuditArtifactSchema, type AuditArtifact } from "@/lib/types";

export type AuditRecord = {
  taskId: string;
  participants: string[];
  riskScore?: number;
  riskDecision: "approved" | "rejected";
  outcome: string;
};

/**
 * Serialize the version 1 payload. Field order is part of the format, and only
 * these fields are copied so prompts and configuration can never leak in.
 */
export function encodeAuditPayload(record: AuditRecord, completedAt: Date): Buffer {
  return Buffer.from(
    JSON.stringify({
      taskId: record.taskId,
      participants: record.participants,
      riskScore: record.riskScore,
      riskDecision: record.riskDecision,
      outcome: record.outcome,
      completedAt: completedAt.toISOString(),
    }),
    "utf8"
  );
}

export function createAuditArtifact(payload: Buffer): AuditArtifact {
  return {
    version: 1,
    algorithm: "sha256",
    encoding: "base64",
    payload: payload.toString("base64"),
    digest: sha256(payload).toString("hex"),
  };
}

export type AuditVerification =
  | { status: "match"; digest: string; payload: Record<string, unknown> }
  | { status: "mismatch"; digest: string; reason: string }
  | { status: "missing" | "invalid"; reason: string };

/**
 * Compare an artifact with a digest obtained independently, normally from the
 * ledger. `input` may be the artifact, an execution receipt, or a task response.
 */
export function verifyAuditArtifact(
  input: unknown,
  expectedDigest: string
): AuditVerification {
  const expected = parseDigest(expectedDigest);
  if (!expected) {
    return {
      status: "invalid",
      reason: "Expected digest must be 64 hex characters or the base64 of 32 bytes",
    };
  }

  const candidate = findArtifact(input);
  if (candidate === undefined) {
    return {
      status: "missing",
      reason:
        "No audit artifact found. Receipts created before artifacts were stored cannot be verified: the hashed bytes were not kept",
    };
  }

  const parsed = AuditArtifactSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      status: "invalid",
      reason: `Unsupported or malformed artifact (${issue.path.join(".") || "root"}: ${issue.message})`,
    };
  }

  const bytes = decodeBase64(parsed.data.payload);
  if (!bytes) return { status: "invalid", reason: "Payload is not canonical base64" };

  let payload: unknown;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    );
  } catch {
    return { status: "invalid", reason: "Payload is not UTF-8 encoded JSON" };
  }
  if (!isObject(payload)) {
    return { status: "invalid", reason: "Payload is not a JSON object" };
  }

  const digest = sha256(bytes).toString("hex");
  if (digest !== expected) {
    return { status: "mismatch", digest, reason: "Payload does not hash to the expected digest" };
  }
  if (digest !== parsed.data.digest) {
    return { status: "mismatch", digest, reason: "Payload does not hash to the artifact's own digest" };
  }
  return { status: "match", digest, payload };
}

function sha256(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

/** Accept hex, or base64 as Horizon returns manageData values. */
function parseDigest(value: string): string | undefined {
  const trimmed = value.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return trimmed.toLowerCase();
  const bytes = decodeBase64(trimmed);
  return bytes?.length === 32 ? bytes.toString("hex") : undefined;
}

/** Buffer silently skips invalid base64, so require an exact round trip. */
function decodeBase64(value: string): Buffer | undefined {
  const bytes = Buffer.from(value, "base64");
  return bytes.length > 0 && bytes.toString("base64") === value ? bytes : undefined;
}

function findArtifact(input: unknown): unknown {
  if (!isObject(input)) return undefined;
  if ("payload" in input) return input;
  if (input.auditArtifact != null) return input.auditArtifact;
  return isObject(input.execution) ? input.execution.auditArtifact ?? undefined : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
