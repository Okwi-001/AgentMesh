/**
 * Pure peer-health rules shared by the server snapshot service and the browser.
 *
 * fresh   — last_seen is a valid timestamp at most FRESHNESS_WINDOW_MS old
 * stale   — last_seen is valid but older than the window
 * unknown — last_seen is missing, malformed, unset, or implausibly in the future
 */
import { z } from "zod";
import type { TopologyPeer, TopologySnapshot } from "@/lib/types";

/** Six missed 5s dashboard polls. An observation exactly this old is still fresh. */
export const FRESHNESS_WINDOW_MS = 30_000;

/** Clock skew tolerated between the AXL node and this process. */
export const FUTURE_SKEW_MS = 5_000;

const TimestampSchema = z.iso.datetime({ offset: true });

/** Parse an RFC 3339 timestamp; undefined when it carries no usable time. */
export function parseLastSeen(value: unknown): number | undefined {
  const parsed = TimestampSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const time = Date.parse(parsed.data);
  // Go serializes an unset time.Time as year 1, which is not an observation.
  return Number.isFinite(time) && time > 0 ? time : undefined;
}

export function classifyObservation(
  lastSeen: unknown,
  now: number
): TopologyPeer["observation"] {
  const seenAt = parseLastSeen(lastSeen);
  if (seenAt === undefined || seenAt - now > FUTURE_SKEW_MS) return "unknown";
  return now - seenAt <= FRESHNESS_WINDOW_MS ? "fresh" : "stale";
}

/**
 * Carry the last successful snapshot through an outage. Source timestamps and
 * takenAt are untouched, observations can only get older, and no peer is
 * reported reachable because nothing currently confirms it.
 */
export function markSnapshotStale(
  snapshot: TopologySnapshot,
  now: number
): TopologySnapshot {
  return {
    ...snapshot,
    status: "stale",
    peers: snapshot.peers.map((peer) => ({
      ...peer,
      reachable: false,
      observation:
        peer.observation === "fresh" && classifyObservation(peer.lastSeen, now) !== "fresh"
          ? "stale"
          : peer.observation,
    })),
  };
}

/**
 * Next browser state after a poll. `received` is null when the request failed
 * or the server has no snapshot; undefined state means nothing was polled yet.
 */
export function nextTopologyState(
  previous: TopologySnapshot | null | undefined,
  received: TopologySnapshot | null,
  now: number
): TopologySnapshot | null {
  if (received) return received;
  return previous ? markSnapshotStale(previous, now) : null;
}
