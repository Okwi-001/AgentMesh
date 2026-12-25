import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAuditArtifact, encodeAuditPayload, verifyAuditArtifact } from "./audit";

const COMPLETED_AT = new Date("2026-12-13T10:20:30.456Z");
const RECORD = {
  taskId: "Meridian-01",
  participants: ["research-alpha", "risk-sentinel", "execution-node"],
  riskScore: 7.2,
  riskDecision: "approved" as const,
  outcome: "Agent risk policy approved Stellar Testnet settlement",
};
const FIXTURE_JSON =
  '{"taskId":"Meridian-01","participants":["research-alpha","risk-sentinel","execution-node"],' +
  '"riskScore":7.2,"riskDecision":"approved",' +
  '"outcome":"Agent risk policy approved Stellar Testnet settlement",' +
  '"completedAt":"2026-12-13T10:20:30.456Z"}';
// Computed independently with sha256sum over FIXTURE_JSON.
const FIXTURE_DIGEST = "80711b775603c27576aec7cbe7a6ea52fc77d35a57417d08bc163651db2b07e6";

const fixture = () => createAuditArtifact(encodeAuditPayload(RECORD, COMPLETED_AT));

test("version 1 payload bytes and digest are fixed", () => {
  const artifact = fixture();
  assert.equal(Buffer.from(artifact.payload, "base64").toString("utf8"), FIXTURE_JSON);
  assert.equal(artifact.digest, FIXTURE_DIGEST);
  assert.equal(verifyAuditArtifact(artifact, FIXTURE_DIGEST).status, "match");
});

test("expected digests may be uppercase hex or Horizon base64", () => {
  const base64 = Buffer.from(FIXTURE_DIGEST, "hex").toString("base64");
  assert.equal(verifyAuditArtifact(fixture(), FIXTURE_DIGEST.toUpperCase()).status, "match");
  assert.equal(verifyAuditArtifact(fixture(), base64).status, "match");
  for (const bad of ["", "abc", FIXTURE_DIGEST.slice(1), "not a digest"]) {
    assert.equal(verifyAuditArtifact(fixture(), bad).status, "invalid");
  }
});

test("source key order does not affect the bytes and extra fields never leak", () => {
  const reordered = {
    prompt: "private prompt",
    secret: "private secret",
    outcome: RECORD.outcome,
    riskDecision: RECORD.riskDecision,
    riskScore: RECORD.riskScore,
    participants: RECORD.participants,
    taskId: RECORD.taskId,
  };
  assert.equal(encodeAuditPayload(reordered, COMPLETED_AT).toString("utf8"), FIXTURE_JSON);
});

test("reordered payload fields are different bytes and do not verify", () => {
  const { taskId, ...rest } = JSON.parse(FIXTURE_JSON);
  const artifact = createAuditArtifact(Buffer.from(JSON.stringify({ ...rest, taskId })));
  assert.equal(verifyAuditArtifact(artifact, FIXTURE_DIGEST).status, "mismatch");
});

test("Unicode names round-trip without normalization", () => {
  const composed = { ...RECORD, participants: ["Zo\u00eb", "研究员", "🤖"] };
  const decomposed = { ...composed, participants: ["Zoe\u0308", "研究员", "🤖"] };
  const artifact = createAuditArtifact(encodeAuditPayload(composed, COMPLETED_AT));
  const result = verifyAuditArtifact(artifact, artifact.digest);
  assert.equal(result.status, "match");
  assert.deepEqual(result.status === "match" && result.payload.participants, composed.participants);
  assert.notEqual(
    createAuditArtifact(encodeAuditPayload(decomposed, COMPLETED_AT)).digest,
    artifact.digest
  );
});

test("modified content is a mismatch even when its embedded digest is updated", () => {
  const forged = createAuditArtifact(Buffer.from(FIXTURE_JSON.replace("7.2", "9.9")));
  assert.equal(verifyAuditArtifact(forged, FIXTURE_DIGEST).status, "mismatch");
  const wrongOwnDigest = { ...fixture(), digest: "0".repeat(64) };
  assert.equal(verifyAuditArtifact(wrongOwnDigest, FIXTURE_DIGEST).status, "mismatch");
});

test("malformed encodings and unsupported versions are invalid", () => {
  const artifact = fixture();
  const withBytes = (bytes: Buffer) => createAuditArtifact(bytes);
  const cases: unknown[] = [
    { ...artifact, payload: `${artifact.payload.slice(0, 8)}!${artifact.payload.slice(8)}` },
    { ...artifact, payload: `${artifact.payload}\n` },
    { ...artifact, payload: 42 },
    { ...artifact, version: 2 },
    { ...artifact, encoding: "hex" },
    { ...artifact, note: "unexpected" },
    withBytes(Buffer.from([0x22, 0xff, 0x22])),
    withBytes(Buffer.from("not json")),
    withBytes(Buffer.from("[]")),
  ];
  for (const input of cases) {
    assert.equal(verifyAuditArtifact(input, FIXTURE_DIGEST).status, "invalid", JSON.stringify(input));
  }
});

test("receipts and task responses verify, older ones report a missing artifact", () => {
  const receipt = { operationId: "audit.meridian01", txHash: "ab", auditArtifact: fixture() };
  assert.equal(verifyAuditArtifact(receipt, FIXTURE_DIGEST).status, "match");
  assert.equal(verifyAuditArtifact({ task: {}, execution: receipt }, FIXTURE_DIGEST).status, "match");
  for (const older of [{ txHash: "ab" }, { task: {}, execution: { txHash: "ab" } }, { execution: null }, null, []]) {
    assert.equal(verifyAuditArtifact(older, FIXTURE_DIGEST).status, "missing");
  }
});

test("offline command reports match, mismatch, older receipt and bad input", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "agentmesh-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string) => {
    const target = path.join(dir, name);
    writeFileSync(target, content);
    return target;
  };
  const run = (...args: string[]) =>
    new Promise<{ status: unknown; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        ["--import", "tsx", "scripts/verify-audit-artifact.ts", ...args],
        (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })
      );
    });

  const good = file("good.json", `\uFEFF${JSON.stringify(fixture())}`);
  const [matched, mismatched, older, broken, usage] = await Promise.all([
    run(good, FIXTURE_DIGEST),
    run(good, "0".repeat(64)),
    run(file("older.json", '{"txHash":"ab"}'), FIXTURE_DIGEST),
    run(file("broken.json", "{"), FIXTURE_DIGEST),
    run(),
  ]);

  assert.equal(matched.status, 0, matched.stderr);
  assert.match(matched.stdout, /^MATCH/);

  assert.equal(mismatched.status, 1);
  assert.match(mismatched.stderr, /^MISMATCH/);

  assert.equal(older.status, 2);
  assert.match(older.stderr, /^MISSING/);

  assert.equal(broken.status, 2);
  assert.equal(usage.status, 2);
});
