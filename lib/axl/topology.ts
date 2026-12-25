/**
 * Live topology polling for the orchestrator node.
 * Converts the raw AXL /topology response into our TopologySnapshot schema and
 * keeps the last successful snapshot, marked stale, while the node is down.
 */
import { AXLClient } from "./client";
import { classifyObservation, markSnapshotStale, parseLastSeen } from "./peer-health";
import type { TopologyPeerRaw, TopologyResponse } from "./types";
import { discoverAgentsWithFailures, type AgentDiscovery } from "@/lib/stellar/registry";
import type { TopologyPeer, TopologySnapshot } from "@/lib/types";

export type TopologyServiceDeps = {
  fetchTopology: () => Promise<TopologyResponse>;
  lookupAgents: () => Promise<AgentDiscovery>;
  now?: () => number;
};

export function createTopologyService({
  fetchTopology,
  lookupAgents,
  now = Date.now,
}: TopologyServiceDeps) {
  let lastSnapshot: TopologySnapshot | null = null;
  let inFlight: Promise<TopologySnapshot | null> | null = null;

  async function refresh(): Promise<TopologySnapshot | null> {
    let raw: TopologyResponse;
    try {
      raw = await fetchTopology();
      if (typeof raw?.our_public_key !== "string" || !raw.our_public_key) {
        throw new Error("AXL topology response has no our_public_key");
      }
      // Go encodes an empty peer list as null.
      if (raw.peers != null && !Array.isArray(raw.peers)) {
        throw new Error("AXL topology response has a malformed peer list");
      }
    } catch (error) {
      console.warn(
        "[AXL] Topology refresh failed:",
        error instanceof Error ? error.message : error
      );
      return lastSnapshot && markSnapshotStale(lastSnapshot, now());
    }

    const takenAt = now();
    const peers = dedupePeers(raw.peers ?? []);

    // Names are decoration: a registry outage must not hide peer health.
    const registry = await lookupAgents().catch((error): AgentDiscovery => {
      console.warn(
        "[AXL] Agent name lookup failed:",
        error instanceof Error ? error.message : error
      );
      return { agents: [], failedAccounts: 1 };
    });
    const names = new Map(
      registry.agents.map((agent) => [agent.axlPeerId.toLowerCase(), agent.name])
    );
    const previousNames = new Map(
      lastSnapshot?.peers.map((peer) => [peer.peerId, peer.agentName])
    );

    lastSnapshot = {
      status: "live",
      selfPeerId: raw.our_public_key,
      takenAt: new Date(takenAt).toISOString(),
      peers: peers.map((peer): TopologyPeer => {
        const name = names.get(peer.public_key);
        // An absent name is only conclusive when every account was readable.
        const lookupFailed = !name && registry.failedAccounts > 0;
        const observation = classifyObservation(peer.last_seen, takenAt);
        return {
          peerId: peer.public_key,
          agentName: name ?? (lookupFailed ? previousNames.get(peer.public_key) : undefined),
          nameLookup: name ? "resolved" : lookupFailed ? "failed" : "unregistered",
          hops: 1,
          observation,
          // Trust the node's link flag unless its own timestamp contradicts it.
          reachable:
            peer.up === undefined
              ? observation === "fresh"
              : peer.up && observation !== "stale",
          lastSeen: peer.last_seen,
        };
      }),
    };
    return lastSnapshot;
  }

  return {
    /** Null only when no snapshot has ever succeeded. */
    getSnapshot(): Promise<TopologySnapshot | null> {
      // Overlapping polls share one refresh so an older response cannot win.
      inFlight ??= refresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}

/**
 * A peer can hold several links (inbound and outbound). Keep one entry per
 * public key with the newest valid timestamp; any live link means it is up.
 */
function dedupePeers(peers: TopologyPeerRaw[]): TopologyPeerRaw[] {
  const byKey = new Map<string, TopologyPeerRaw>();
  for (const raw of peers) {
    if (typeof raw?.public_key !== "string" || !raw.public_key) continue;
    const peer: TopologyPeerRaw = {
      addr: raw.addr,
      public_key: raw.public_key.toLowerCase(),
      up: typeof raw.up === "boolean" ? raw.up : undefined,
      last_seen: typeof raw.last_seen === "string" ? raw.last_seen : undefined,
    };
    const existing = byKey.get(peer.public_key);
    if (!existing) {
      byKey.set(peer.public_key, peer);
      continue;
    }
    const newer =
      (parseLastSeen(peer.last_seen) ?? -Infinity) >
      (parseLastSeen(existing.last_seen) ?? -Infinity)
        ? peer
        : existing;
    byKey.set(peer.public_key, {
      ...newer,
      up:
        existing.up === undefined && peer.up === undefined
          ? undefined
          : existing.up === true || peer.up === true,
    });
  }
  return [...byKey.values()];
}

const orchestrator = new AXLClient(9002);
const topologyService = createTopologyService({
  fetchTopology: () => orchestrator.getTopology(),
  lookupAgents: discoverAgentsWithFailures,
});

export const getTopologySnapshot = topologyService.getSnapshot;
