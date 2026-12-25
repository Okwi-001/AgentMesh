#!/usr/bin/env tsx
/**
 * Offline check of an exported audit artifact against an expected digest.
 * Exit codes: 0 match, 1 mismatch, 2 missing or unusable input.
 */
import { readFileSync } from "node:fs";
import { verifyAuditArtifact } from "@/lib/stellar/audit";

function main(): number {
  const args = process.argv.slice(2);
  if (args.length !== 2) {
    console.error("Usage: pnpm audit:verify <artifact.json> <expected-sha256>");
    return 2;
  }
  const [file, expectedDigest] = args;

  let input: unknown;
  try {
    // Some Windows tools prepend a BOM when saving JSON.
    input = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    console.error(`INVALID: cannot read ${file}: ${error instanceof Error ? error.message : error}`);
    return 2;
  }

  const result = verifyAuditArtifact(input, expectedDigest);
  switch (result.status) {
    case "match":
      console.log(`MATCH sha256 ${result.digest}`);
      console.log(JSON.stringify(result.payload, null, 2));
      return 0;
    case "mismatch":
      console.error(`MISMATCH: ${result.reason}`);
      console.error(`computed sha256 ${result.digest}`);
      return 1;
    default:
      console.error(`${result.status.toUpperCase()}: ${result.reason}`);
      return 2;
  }
}

process.exitCode = main();
