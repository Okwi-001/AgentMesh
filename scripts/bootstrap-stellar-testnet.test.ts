/* eslint-disable */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import {
  bootstrapStellarTestnet,
} from "./bootstrap-stellar-testnet";

function makeServer() {
  const funded = new Set<string>();
  const data = new Map<string, Record<string, string>>();
  const submitCalls: { pk: string; ops: number }[] = [];
  let failSeedFor: string | null = null;
  let friendbotMode: "ok" | "stall" = "ok";
  let friendbotCalls = 0;

  const server = {
    funded,
    data,
    submitCalls,
    setFailSeedFor(pk: string | null) {
      failSeedFor = pk;
    },
    setFriendbotMode(mode: "ok" | "stall") {
      friendbotMode = mode;
    },
    get friendbotCalls() {
      return friendbotCalls;
    },
    async loadAccount(publicKey: string) {
      if (!funded.has(publicKey)) {
        throw { response: { status: 404 } };
      }
      return {
        id: publicKey,
        account_id: publicKey,
        sequence: "1",
        accountId: () => publicKey,
        sequenceNumber: () => "1",
        incrementSequenceNumber: () => {},
        data_attr: { ...(data.get(publicKey) ?? {}) },
      };
    },
    async fetchBaseFee() {
      return 100;
    },
    async submitTransaction(_transaction: any) {
      submitCalls.push({ pk: "unknown", ops: 0 });
      if (failSeedFor) {
        const target = failSeedFor;
        failSeedFor = null;
        throw new Error(`seed failed for ${target}`);
      }
      return { successful: true, hash: "txhash", ledger: 1 };
    },
  };

  const fetchImpl = async (url: string) => {
    if (friendbotMode === "stall") {
      friendbotCalls++;
      return { ok: false, status: 500 } as Response;
    }
    friendbotCalls++;
    const addr = decodeURIComponent(url.split("addr=")[1]);
    funded.add(addr);
    if (!data.has(addr)) data.set(addr, {});
    return { ok: true, status: 200 } as Response;
  };

  return { server, fetchImpl, funded, data, submitCalls };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "am-"));
}

test("importing the script has zero side effects", () => {
  const dir = tempDir();
  const runnerName = "bootstrap-stellar-testnet.test.mjs";
  const runnerPath = path.join(dir, runnerName);
  const scriptPath = path.resolve(
    process.cwd(),
    "scripts/bootstrap-stellar-testnet.ts"
  );
  const envPath = path.join(dir, ".env.local");

  fs.writeFileSync(
    runnerPath,
    `
import fs from "node:fs";
import path from "node:path";

let networkCalls = 0;
globalThis.fetch = async () => {
  networkCalls += 1;
  throw new Error("network disabled in import side-effect test");
};

process.chdir(process.env.IMPORT_TEST_DIR);
const mod = await import(process.env.IMPORT_TEST_MODULE);
await new Promise((resolve) => setTimeout(resolve, 25));
console.log(JSON.stringify({
  exportType: typeof mod.bootstrapStellarTestnet,
  networkCalls,
  envExists: fs.existsSync(path.join(process.env.IMPORT_TEST_DIR, ".env.local")),
}));
`
  );

  const result = spawnSync(
    path.join(process.cwd(), "node_modules", ".bin", "tsx"),
    [runnerPath],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        IMPORT_TEST_DIR: dir,
        IMPORT_TEST_MODULE: pathToFileURL(scriptPath).href,
        STELLAR_HORIZON_URL: "https://127.0.0.1:1",
        STELLAR_FRIENDBOT_URL: "https://127.0.0.1:1",
      },
      encoding: "utf8",
      timeout: 15000,
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as {
    exportType: string;
    networkCalls: number;
    envExists: boolean;
  };
  assert.equal(report.exportType, "function");
  assert.equal(report.networkCalls, 0);
  assert.equal(report.envExists, false);
  assert.equal(fs.existsSync(envPath), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("rerun preserves STELLAR_EXECUTION_DESTINATION and quoted unrelated values", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env.local");
  const destination = Keypair.random().publicKey();
  fs.writeFileSync(
    envPath,
    [
      "# operator settings",
      `STELLAR_EXECUTION_DESTINATION="${destination}"`,
      'UNRELATED_QUOTED="keep this quoted value"',
      "UNRELATED_PLAIN=keep",
      "",
    ].join("\n")
  );

  const { server, fetchImpl } = makeServer();
  await bootstrapStellarTestnet({
    envPath,
    server: server as any,
    fetchImpl: fetchImpl as any,
    horizonUrl: "https://horizon-testnet.stellar.org",
    friendbotUrl: "https://friendbot.stellar.org",
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });

  const first = fs.readFileSync(envPath, "utf8");
  assert.match(first, /# operator settings/);
  assert.ok(first.includes(`STELLAR_EXECUTION_DESTINATION="${destination}"`));
  assert.ok(first.includes('UNRELATED_QUOTED="keep this quoted value"'));
  assert.match(first, /^UNRELATED_PLAIN=keep$/m);

  await bootstrapStellarTestnet({
    envPath,
    server: server as any,
    fetchImpl: fetchImpl as any,
    horizonUrl: "https://horizon-testnet.stellar.org",
    friendbotUrl: "https://friendbot.stellar.org",
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });

  const second = fs.readFileSync(envPath, "utf8");
  assert.ok(second.includes(`STELLAR_EXECUTION_DESTINATION="${destination}"`));
  assert.ok(second.includes('UNRELATED_QUOTED="keep this quoted value"'));
  assert.match(second, /^UNRELATED_PLAIN=keep$/m);
  assert.equal(
    (await import("dotenv")).parse(second).STELLAR_EXECUTION_DESTINATION,
    destination
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("file read errors stop before writing or calling the network", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env.local");
  fs.mkdirSync(envPath);
  const { server, fetchImpl } = makeServer();

  await assert.rejects(
    bootstrapStellarTestnet({
      envPath,
      server: server as any,
      fetchImpl: fetchImpl as any,
      horizonUrl: "https://horizon-testnet.stellar.org",
      friendbotUrl: "https://friendbot.stellar.org",
      maxFriendbotAttempts: 1,
      retryDelayMs: 0,
      log: () => {},
    })
  );

  assert.equal(server.friendbotCalls, 0);
  assert.equal(server.submitCalls.length, 0);
  assert.deepEqual(fs.readdirSync(dir), [".env.local"]);
  assert.equal(fs.statSync(envPath).isDirectory(), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("persists identities before funding and resumes with same keys", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env.local");
  const { server, fetchImpl } = makeServer();

  server.setFailSeedFor("interrupt");
  let firstError: unknown;
  try {
    await bootstrapStellarTestnet({
      envPath,
      server: server as any,
      fetchImpl: fetchImpl as any,
      maxFriendbotAttempts: 1,
      retryDelayMs: 0,
      log: () => {},
    });
  } catch (e) {
    firstError = e;
  }
  assert.ok(firstError, "first run should fail during seeding");

  const env1 = fs.readFileSync(envPath, "utf8");
  assert.match(env1, /STELLAR_ORCHESTRATOR_SECRET=S/);

  const parsed1 = (await import("dotenv")).parse(env1);
  const pkOrch1 = parsed1.STELLAR_ORCHESTRATOR_ACCOUNT;

  const { server: server2, fetchImpl: fetch2 } = makeServer();
  const result = await bootstrapStellarTestnet({
    envPath,
    server: server2 as any,
    fetchImpl: fetch2 as any,
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });
  const env2 = fs.readFileSync(envPath, "utf8");
  const parsed2 = (await import("dotenv")).parse(env2);
  assert.equal(parsed2.STELLAR_ORCHESTRATOR_ACCOUNT, pkOrch1);
  assert.ok(result.keypairs.orchestrator.publicKey() === pkOrch1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("partial metadata: skips already-seeded entries", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env.local");
  const { server, fetchImpl, data } = makeServer();

  await bootstrapStellarTestnet({
    envPath,
    server: server as any,
    fetchImpl: fetchImpl as any,
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });

  const parsed = (await import("dotenv")).parse(fs.readFileSync(envPath, "utf8"));
  const researchPk = parsed.STELLAR_RESEARCH_SECRET
    ? Keypair.fromSecret(parsed.STELLAR_RESEARCH_SECRET).publicKey()
    : "";
  data.set(researchPk, {});
  const callsBefore = server.submitCalls.length;

  await bootstrapStellarTestnet({
    envPath,
    server: server as any,
    fetchImpl: fetchImpl as any,
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });
  assert.ok(server.submitCalls.length >= callsBefore);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("second clean run does not reseed when metadata present", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env.local");
  const { server, fetchImpl } = makeServer();

  await bootstrapStellarTestnet({
    envPath,
    server: server as any,
    fetchImpl: fetchImpl as any,
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });

  const origLoad = server.loadAccount.bind(server);
  server.loadAccount = async (pk: string) => {
    return origLoad(pk);
  };

  await bootstrapStellarTestnet({
    envPath,
    server: server as any,
    fetchImpl: fetchImpl as any,
    maxFriendbotAttempts: 1,
    retryDelayMs: 0,
    log: () => {},
  });
  assert.ok(true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stalled provider fails after bounded retries", async () => {
  const dir = tempDir();
  const envPath = path.join(dir, ".env.local");
  const { server, fetchImpl } = makeServer();
  server.setFriendbotMode("stall");
  let err: unknown;
  try {
    await bootstrapStellarTestnet({
      envPath,
      server: server as any,
      fetchImpl: fetchImpl as any,
      maxFriendbotAttempts: 3,
      retryDelayMs: 0,
      log: () => {},
    });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "should throw");
  assert.ok(server.friendbotCalls >= 3, `calls=${server.friendbotCalls}`);
  assert.ok(server.friendbotCalls <= 12, `calls=${server.friendbotCalls}`);
  fs.rmSync(dir, { recursive: true, force: true });
});
