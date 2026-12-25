import assert from "node:assert/strict";
import test from "node:test";
import { MOCK_AGENTS } from "@/lib/mock/seed";
import type { AgentDiscovery } from "@/lib/stellar/registry";
import { FRESHNESS_WINDOW_MS } from "./peer-health";
import { createTopologyService } from "./topology";
import type { TopologyPeerRaw, TopologyResponse } from "./types";

const START = Date.parse("2026-12-13T12:00:00.000Z");
const [research, risk] = MOCK_AGENTS;

function harness(initialPeers: TopologyPeerRaw[] | null) {
  const state = {
    now: START,
    peers: initialPeers,
    error: undefined as Error | undefined,
    registry: { agents: MOCK_AGENTS, failedAccounts: 0 } as AgentDiscovery | Error,
    fetches: 0,
  };
  const service = createTopologyService({
    now: () => state.now,
    fetchTopology: async (): Promise<TopologyResponse> => {
      state.fetches += 1;
      if (state.error) throw state.error;
      return { our_ipv6: "::1", our_public_key: "self", peers: state.peers, tree: [] };
    },
    lookupAgents: async () => {
      if (state.registry instanceof Error) throw state.registry;
      return state.registry;
    },
  });
  return { state, service };
}

const peer = (public_key: string, extra: Partial<TopologyPeerRaw> = {}): TopologyPeerRaw => ({
  addr: "",
  public_key,
  ...extra,
});
const iso = (offset = 0) => new Date(START + offset).toISOString();

test("source timestamps are preserved and never invented", async () => {
  const lastSeen = "2026-12-13T14:00:00.123456789+02:00";
  const { service } = harness([
    peer("a", { last_seen: lastSeen }),
    peer("b", { up: true }),
    peer("c", { last_seen: "garbage" }),
    peer("d", { up: true, last_seen: iso(-FRESHNESS_WINDOW_MS - 1) }),
    peer("e", { up: false, last_seen: iso() }),
  ]);
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot?.status, "live");
  assert.deepEqual(
    snapshot?.peers.map((p) => [p.peerId, p.observation, p.reachable, p.lastSeen]),
    [
      ["a", "fresh", true, lastSeen],
      ["b", "unknown", true, undefined],
      ["c", "unknown", false, "garbage"],
      ["d", "stale", false, iso(-FRESHNESS_WINDOW_MS - 1)],
      ["e", "fresh", false, iso()],
    ]
  );
});

test("duplicate links collapse to the newest valid observation", async () => {
  const { service } = harness([
    peer("AA", { up: false, last_seen: iso(-60_000) }),
    peer("aa", { up: true, last_seen: iso(-1_000) }),
    peer("aa", { up: false, last_seen: "garbage" }),
    peer(""),
  ]);
  const snapshot = await service.getSnapshot();
  assert.equal(snapshot?.peers.length, 1);
  assert.equal(snapshot?.peers[0].lastSeen, iso(-1_000));
  assert.equal(snapshot?.peers[0].reachable, true);
});

test("a null peer list is an empty mesh", async () => {
  assert.deepEqual((await harness(null).service.getSnapshot())?.peers, []);
});

test("partial and total registry failures keep peer health and known names", async () => {
  const { state, service } = harness([peer(research.axlPeerId), peer(risk.axlPeerId), peer("ff")]);
  const names = async () =>
    (await service.getSnapshot())?.peers.map((p) => [p.agentName, p.nameLookup]);

  state.registry = { agents: [research], failedAccounts: 1 };
  assert.deepEqual(await names(), [
    [research.name, "resolved"],
    [undefined, "failed"],
    [undefined, "failed"],
  ]);

  state.registry = { agents: MOCK_AGENTS, failedAccounts: 0 };
  assert.deepEqual((await names())?.[2], [undefined, "unregistered"]);

  state.registry = new Error("Horizon down");
  assert.deepEqual((await names())?.slice(0, 2), [
    [research.name, "failed"],
    [risk.name, "failed"],
  ]);
});

test("an outage serves the last snapshot as stale, then recovers", async () => {
  const { state, service } = harness([peer("a", { up: true, last_seen: iso() })]);

  state.error = new Error("connection refused");
  assert.equal(await service.getSnapshot(), null);

  state.error = undefined;
  assert.equal((await service.getSnapshot())?.status, "live");

  state.error = new Error("connection refused");
  state.now = START + FRESHNESS_WINDOW_MS + 1;
  const stale = await service.getSnapshot();
  assert.equal(stale?.status, "stale");
  assert.equal(stale?.takenAt, iso());
  assert.equal(stale?.peers[0].observation, "stale");
  assert.equal(stale?.peers[0].reachable, false);

  state.error = undefined;
  state.peers = [peer("a", { up: true, last_seen: new Date(state.now).toISOString() })];
  const recovered = await service.getSnapshot();
  assert.equal(recovered?.status, "live");
  assert.equal(recovered?.takenAt, new Date(state.now).toISOString());
  assert.equal(recovered?.peers[0].observation, "fresh");
  assert.equal(recovered?.peers[0].reachable, true);
});

test("overlapping polls share one refresh", async () => {
  const { state, service } = harness([]);
  await Promise.all([service.getSnapshot(), service.getSnapshot()]);
  assert.equal(state.fetches, 1);
  await service.getSnapshot();
  assert.equal(state.fetches, 2);
});
