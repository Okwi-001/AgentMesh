import type {
  Agent,
  CoordinationEvent,
  ExecutionResult,
  Task,
} from "@/lib/types";

export const MOCK_AGENTS: Agent[] = [
  {
    name: "research-alpha",
    stellarAccount: "GA6WQQU5X7CXVDEJCY5QCOAFOQ64ECJ5BWA2T4KR7OY3576VMZISO2NP",
    description: "Stellar market research and context agent.",
    role: "researcher",
    capabilities: ["research", "analysis"],
    skills: ["analyze_token", "gather_context"],
    axlPeerId: "d4ce9a1cd9a30c2d0c8c826e5f5921b3f17ea06adf3f9972a52f4d0bf622ce3d",
    axlEndpoint: "http://localhost:9003",
    pricePerTaskUsdc: 0.25,
    model: "claude-opus-4-7",
    attestation: "testnet-demo-attestation-research",
    online: true,
  },
  {
    name: "risk-sentinel",
    stellarAccount: "GBKMQ46KSCLDVI64CXUS3XRNNQILLSAUQG2NVSSD23B56FOPQV6XCAWA",
    description: "Policy and risk scoring agent with explicit go/no-go output.",
    role: "evaluator",
    capabilities: ["risk", "analysis"],
    skills: ["score_risk", "decide_go_no_go"],
    axlPeerId: "e68bc383aca31dceb8da5554426c7073595258e37db032b85ed07b4edc4b35af",
    axlEndpoint: "http://localhost:9004",
    pricePerTaskUsdc: 0.4,
    model: "claude-opus-4-7",
    attestation: "testnet-demo-attestation-risk",
    online: true,
  },
  {
    name: "execution-node",
    stellarAccount: "GDNB7V22JXMZZ7VSPTBX4KS2OY3HINZVHUELVSVJZDFTG42DPRNJDTMI",
    description: "Authorized Stellar Testnet settlement and audit agent.",
    role: "executor",
    capabilities: ["execution", "monitoring"],
    skills: ["execute_intent"],
    axlPeerId: "6c209cf219c2b7e3783c6a82acccc245cb95aa573b122ebc79cf23fd0bbc15a2",
    axlEndpoint: "http://localhost:9005",
    pricePerTaskUsdc: 0.1,
    model: "claude-opus-4-7",
    attestation: "testnet-demo-attestation-execution",
    online: true,
  },
];

const DEMO_TX =
  "4d7c8b2a1e9f6c3d5b8a7f0c2d4e6f8a1b3c5d7e9f1a2b3c4d5e6f7a8b9c0d1e";

export const MOCK_TASK_DEMO: Task = {
  id: "demo",
  title: "XLM payment — execute after agent risk approval",
  prompt:
    "Analyze the requested 0.1 XLM settlement. If the risk score is at least 6/10, submit the payment and audit digest to Stellar Testnet.",
  category: "execution-request",
  status: "execution-complete",
  createdAt: new Date(Date.now() - 1000 * 60 * 8).toISOString(),
  updatedAt: new Date(Date.now() - 1000 * 60).toISOString(),
  participants: ["research-alpha", "risk-sentinel", "execution-node"],
  riskScore: 7.2,
  riskDecision: "approved",
  executionTxHash: DEMO_TX,
  executionLedger: 1_234_567,
  auditKey: "audit.demo",
  finalSummary:
    "Submitted an XLM payment and immutable audit digest to Stellar Testnet after the risk policy approved the task.",
};

export const MOCK_EVENTS_DEMO: CoordinationEvent[] = [
  event("evt-01", "task.submitted", "system", "User submitted execution-request task", 8),
  event("evt-02", "discovery.completed", "stellar", "Resolved 3 agents from Stellar account data entries", 7.5),
  {
    ...event("evt-03", "axl.send", "gensyn", "Dispatching analyze_token over AXL", 7),
    fromAgent: "orchestrator",
    toAgent: "research-alpha",
    skill: "analyze_token",
  },
  {
    ...event("evt-04", "skill.responded", "gensyn", "Research complete: XLM settlement context ready", 6),
    fromAgent: "research-alpha",
    skill: "analyze_token",
  },
  {
    ...event("evt-05", "axl.send", "gensyn", "Forwarding findings for risk scoring", 5.5),
    fromAgent: "research-alpha",
    toAgent: "risk-sentinel",
    skill: "score_risk",
  },
  {
    ...event("evt-06", "skill.responded", "gensyn", "risk_score:7.2 decision:approved", 5),
    fromAgent: "risk-sentinel",
    skill: "score_risk",
  },
  {
    ...event("evt-07", "stellar.authorized", "stellar", "Stellar account role check passed for evaluator", 4.5),
    fromAgent: "execution-node",
  },
  {
    ...event("evt-08", "execution.requested", "stellar", "Building signed Stellar Testnet payment + manageData transaction", 4),
    fromAgent: "execution-node",
  },
  {
    ...event("evt-09", "execution.confirmed", "stellar", `Transaction ${DEMO_TX.slice(0, 12)}… confirmed`, 2),
    fromAgent: "execution-node",
    data: { txHash: DEMO_TX, ledger: 1_234_567, feeCharged: "400" },
  },
  event("evt-10", "audit.recorded", "stellar", "audit.demo recorded as SHA-256 account data", 1.5),
  event("evt-11", "task.completed", "system", "Task completed end-to-end", 1),
];

export const MOCK_EXECUTION_DEMO: ExecutionResult = {
  taskId: "demo",
  operationId: "audit.demo",
  status: "succeeded",
  txHash: DEMO_TX,
  ledger: 1_234_567,
  feeCharged: "400 stroops",
  chain: "stellar-testnet",
  startedAt: new Date(Date.now() - 1000 * 60 * 4).toISOString(),
  completedAt: new Date(Date.now() - 1000 * 60 * 2).toISOString(),
  logs: [
    "Loaded executor sequence number from Horizon",
    "Added native XLM payment operation",
    "Added SHA-256 audit digest with manageData",
    "Signed with the executor testnet key",
    "Horizon accepted the transaction",
    "Ledger 1,234,567 confirmed",
  ],
};

function event(
  id: string,
  type: CoordinationEvent["type"],
  layer: CoordinationEvent["layer"],
  payloadPreview: string,
  minutesAgo: number
): CoordinationEvent {
  return {
    id,
    taskId: "demo",
    type,
    layer,
    payloadPreview,
    timestamp: new Date(Date.now() - 1000 * 60 * minutesAgo).toISOString(),
  };
}
