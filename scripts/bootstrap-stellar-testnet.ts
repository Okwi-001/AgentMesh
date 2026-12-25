#!/usr/bin/env tsx
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config, parse } from "dotenv";
import {
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  NotFoundError,
} from "@stellar/stellar-sdk";
import { networkConfig } from "@/lib/config/runtime";

const root = process.cwd();

export type BootstrapIdentityName =
  | "orchestrator"
  | "research"
  | "risk"
  | "execution";

export interface BootstrapKeypairs {
  orchestrator: Keypair;
  research: Keypair;
  risk: Keypair;
  execution: Keypair;
}

export interface BootstrapAgentData {
  keypair: Keypair;
  data: Record<string, string>;
}

export interface BootstrapServer {
  loadAccount(publicKey: string): Promise<{
    data_attr?: Record<string, string>;
  }>;
  fetchBaseFee(): Promise<number>;
  submitTransaction(transaction: unknown): Promise<{
    successful: boolean;
    hash: string;
    ledger: number;
  }>;
}

export interface BootstrapOptions {
  rootDir?: string;
  envPath?: string;
  horizonUrl?: string;
  friendbotUrl?: string;
  server?: BootstrapServer;
  fetchImpl?: typeof fetch;
  maxFriendbotAttempts?: number;
  retryDelayMs?: number;
  log?: (message: string) => void;
  errorLog?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface BootstrapResult {
  envPath: string;
  keypairs: BootstrapKeypairs;
  agents: BootstrapAgentData[];
}

const AGENT_DEFINITIONS: Omit<BootstrapAgentData, "keypair">[] = [
  {
    data: {
      "agent.name": "research-alpha",
      "agent.role": "researcher",
      "agent.capabilities": "research,analysis",
      "agent.skills": "analyze_token,gather_context",
      "agent.description": "Stellar market research and context agent",
      "agent.price": "0.25",
      "agent.model": "claude-opus-4-7",
      "axl.peer_id":
        "d4ce9a1cd9a30c2d0c8c826e5f5921b3f17ea06adf3f9972a52f4d0bf622ce3d",
    },
  },
  {
    data: {
      "agent.name": "risk-sentinel",
      "agent.role": "evaluator",
      "agent.capabilities": "risk,analysis",
      "agent.skills": "score_risk,decide_go_no_go",
      "agent.description": "Policy and risk scoring agent",
      "agent.price": "0.40",
      "agent.model": "claude-opus-4-7",
      "axl.peer_id":
        "e68bc383aca31dceb8da5554426c7073595258e37db032b85ed07b4edc4b35af",
    },
  },
  {
    data: {
      "agent.name": "execution-node",
      "agent.role": "executor",
      "agent.capabilities": "execution,monitoring",
      "agent.skills": "execute_intent",
      "agent.description": "Authorized Stellar Testnet settlement agent",
      "agent.price": "0.10",
      "agent.model": "claude-opus-4-7",
      "axl.peer_id":
        "6c209cf219c2b7e3783c6a82acccc245cb95aa573b122ebc79cf23fd0bbc15a2",
    },
  },
];

const ENV_LINE_PATTERN =
  /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMissingAccountError(error: unknown): boolean {
  if (error instanceof NotFoundError) return true;
  const status =
    (error as { response?: { status?: number } })?.response?.status ??
    (error as { status?: number })?.status ??
    (error as { statusCode?: number })?.statusCode;
  if (status === 404) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /not found|404/i.test(message) && !/timeout|network|fetch/i.test(message);
}

function base64Decode(value: string): string {
  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    return value;
  }
}

function keypairFrom(secret?: string): Keypair {
  return secret ? Keypair.fromSecret(secret) : Keypair.random();
}

function readEnvFile(envPath: string): {
  text: string;
  values: Record<string, string>;
} {
  let text: string;
  try {
    text = fs.readFileSync(envPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { text: "", values: {} };
    }
    throw error;
  }
  return { text, values: parse(text) };
}

function upsertEnvText(
  existingText: string,
  existingValues: Record<string, string>,
  updates: Record<string, string>
): string {
  const lines =
    existingText.length > 0
      ? existingText.replace(/\r?\n$/, "").split(/\r?\n/)
      : [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const line of lines) {
    const key = ENV_LINE_PATTERN.exec(line)?.[1];
    if (key !== undefined && Object.prototype.hasOwnProperty.call(updates, key)) {
      if (!seen.has(key)) {
        result.push(
          existingValues[key] === updates[key] ? line : `${key}=${updates[key]}`
        );
        seen.add(key);
      }
      continue;
    }
    result.push(line);
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) result.push(`${key}=${value}`);
  }

  return `${result.join("\n")}\n`;
}

function writeEnvFileAtomic(
  envPath: string,
  content: string,
  existingText: string
): void {
  const dir = path.dirname(envPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (existingText === content) return;
  const tmp = path.join(
    dir,
    `.${path.basename(envPath)}.${process.pid}.${Date.now()}.tmp`
  );
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, envPath);
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    /* ignore */
  }
}

export class StellarTestnetBootstrap {
  private readonly options: BootstrapOptions;
  private readonly envPath: string;
  private readonly horizonUrl: string;
  private readonly friendbotUrl: string;
  private readonly server: BootstrapServer;
  private readonly fetchImpl: typeof fetch;
  private readonly maxFriendbotAttempts: number;
  private readonly retryDelayMs: number;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: BootstrapOptions = {}) {
    this.options = options;
    this.envPath =
      options.envPath ??
      path.join(options.rootDir ?? root, ".env.local");
    const networkDefaults =
      options.horizonUrl && options.friendbotUrl
        ? undefined
        : networkConfig(process.env);
    this.horizonUrl =
      options.horizonUrl ??
      networkDefaults?.horizonUrl ??
      "https://horizon-testnet.stellar.org";
    this.friendbotUrl =
      options.friendbotUrl ??
      networkDefaults?.friendbotUrl ??
      "https://friendbot.stellar.org";
    this.server =
      options.server ??
      (new Horizon.Server(this.horizonUrl) as unknown as BootstrapServer);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxFriendbotAttempts = options.maxFriendbotAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 0;
    this.log = options.log ?? ((message: string) => console.log(message));
    this.sleep = options.sleep ?? defaultSleep;
  }

  async run(): Promise<BootstrapResult> {
    // File read errors must stop the run before any write or network call.
    const { text: existingText, values: existing } = readEnvFile(this.envPath);

    // Generate or reuse identities. Persist before any network operation.
    const keys: BootstrapKeypairs = {
      orchestrator: keypairFrom(existing.STELLAR_ORCHESTRATOR_SECRET),
      research: keypairFrom(existing.STELLAR_RESEARCH_SECRET),
      risk: keypairFrom(existing.STELLAR_RISK_SECRET),
      execution: keypairFrom(existing.STELLAR_EXECUTOR_SECRET),
    };

    const updates: Record<string, string> = {
      STELLAR_HORIZON_URL: this.horizonUrl,
      STELLAR_FRIENDBOT_URL: this.friendbotUrl,
      STELLAR_ORCHESTRATOR_SECRET: keys.orchestrator.secret(),
      STELLAR_ORCHESTRATOR_ACCOUNT: keys.orchestrator.publicKey(),
      STELLAR_RESEARCH_SECRET: keys.research.secret(),
      STELLAR_RISK_SECRET: keys.risk.secret(),
      STELLAR_EXECUTOR_SECRET: keys.execution.secret(),
      STELLAR_AGENT_ACCOUNTS: [
        keys.research.publicKey(),
        keys.risk.publicKey(),
        keys.execution.publicKey(),
      ].join(","),
      STELLAR_EXECUTION_AMOUNT_XLM:
        existing.STELLAR_EXECUTION_AMOUNT_XLM?.trim() || "0.0000001",
    };
    if (!existing.STELLAR_EXECUTION_DESTINATION?.trim()) {
      updates.STELLAR_EXECUTION_DESTINATION = keys.orchestrator.publicKey();
    }

    // Preserve unrelated lines (including quoted values) and existing entries.
    const nextText = upsertEnvText(existingText, existing, updates);
    writeEnvFileAtomic(this.envPath, nextText, existingText);

    // Fund accounts with bounded retries and missing-vs-transient distinction.
    for (const keypair of Object.values(keys)) {
      await this.fundIfMissing(keypair.publicKey());
    }

    const agents: BootstrapAgentData[] = AGENT_DEFINITIONS.map((definition, index) => {
      const keypair =
        index === 0 ? keys.research : index === 1 ? keys.risk : keys.execution;
      return {
        keypair,
        data: {
          ...definition.data,
          "agent.attestation": createHash("sha256")
            .update(keypair.publicKey())
            .digest("hex"),
        },
      };
    });

    for (const agent of agents) {
      await this.seedAgent(agent.keypair, agent.data);
    }

    this.log("Stellar Testnet bootstrap complete.");
    this.log(`Orchestrator: ${keys.orchestrator.publicKey()}`);
    for (const agent of agents) {
      this.log(`${agent.data["agent.name"]}: ${agent.keypair.publicKey()}`);
    }
    this.log("Secrets were written only to ignored .env.local (mode 0600).");

    return { envPath: this.envPath, keypairs: keys, agents };
  }

  private async fundIfMissing(publicKey: string): Promise<void> {
    // Distinguish missing account from transient lookup error.
    try {
      await this.server.loadAccount(publicKey);
      return;
    } catch (error) {
      if (!isMissingAccountError(error)) {
        throw error;
      }
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxFriendbotAttempts; attempt++) {
      try {
        const response = await this.fetchImpl(
          `${this.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`
        );
        if (response.ok) return;
        lastError = new Error(
          `Friendbot funding failed for ${publicKey}: ${response.status}`
        );
      } catch (error) {
        lastError = error;
      }
      if (attempt < this.maxFriendbotAttempts) {
        await this.sleep(this.retryDelayMs);
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`Friendbot funding failed for ${publicKey}`);
  }

  private async seedAgent(
    keypair: Keypair,
    data: Record<string, string>
  ): Promise<void> {
    const account = await this.server.loadAccount(keypair.publicKey());

    // Compare existing metadata before writing.
    const operations: unknown[] = [];
    for (const [name, value] of Object.entries(data)) {
      const existingEncoded = account.data_attr?.[name];
      const existingValue =
        existingEncoded !== undefined ? base64Decode(existingEncoded) : undefined;
      if (existingValue === value) continue;
      operations.push({ name, value });
    }

    if (operations.length === 0) {
      this.log(`Metadata already seeded for ${keypair.publicKey()}; skipping.`);
      return;
    }

    const fee = await this.server.fetchBaseFee();
    let builder = new TransactionBuilder(account as never, {
      fee: String(fee),
      networkPassphrase: Networks.TESTNET,
    });

    for (const op of operations as { name: string; value: string }[]) {
      builder = builder.addOperation(
        Operation.manageData({ name: op.name, value: op.value })
      );
    }

    const transaction = builder.setTimeout(60).build();
    transaction.sign(keypair);
    const result = await this.server.submitTransaction(transaction);
    if (result && result.successful === false) {
      throw new Error(`Stellar transaction ${result.hash} was not successful`);
    }
  }
}

export async function bootstrapStellarTestnet(
  options: BootstrapOptions = {}
): Promise<BootstrapResult> {
  const instance = new StellarTestnetBootstrap(options);
  return instance.run();
}

// Backwards-compatible aliases
export const bootstrap = bootstrapStellarTestnet;
export const runBootstrap = bootstrapStellarTestnet;
export const bootstrapTestnet = bootstrapStellarTestnet;
export { bootstrapStellarTestnet as default };

export async function main(): Promise<void> {
  config({ path: path.join(root, ".env.local") });
  try {
    await bootstrapStellarTestnet();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  }
}

// Run only when this file is the exact entry point. Importing this module
// (for example from a test file whose name contains "bootstrap-stellar-testnet")
// must not run bootstrap, write .env.local, or touch Stellar Testnet.
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(entry) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(entry) === path.resolve(modulePath);
  }
}

if (isEntryPoint()) {
  void main();
}
