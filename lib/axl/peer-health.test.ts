import assert from "node:assert/strict";
import test from "node:test";
import type { TopologySnapshot } from "@/lib/types";
import {
  classifyObservation,
  FRESHNESS_WINDOW_MS,
  FUTURE_SKEW_MS,
  nextTopologyState,
} from "./peer-health";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const at = (offset: number) => new Date(NOW + offset).toISOString();

test("the freshness window and clock-skew boundaries are inclusive", () => {
  assert.equal(classifyObservation(at(0), NOW), "fresh");
  assert.equal(classifyObservation(at(-FRESHNESS_WINDOW_MS), NOW), "fresh");
  assert.equal(classifyObservation(at(-FRESHNESS_WINDOW_MS - 1), NOW), "stale");
  assert.equal(classifyObservation(at(FUTURE_SKEW_MS), NOW), "fresh");
  assert.equal(classifyObservation(at(FUTURE_SKEW_MS + 1), NOW), "unknown");
});

test("RFC 3339 offsets and nanoseconds from Go are accepted", () => {
  assert.equal(classifyObservation("2026-12-13T14:00:00.123456789+02:00", NOW), "fresh");
});

test("missing, invalid and unset timestamps are unknown", () => {
  for (const value of [undefined, null, "", "yesterday", "1", 1, "2026-13-45T00:00:00Z", "0001-01-01T00:00:00Z"]) {
    assert.equal(classifyObservation(value, NOW), "unknown", String(value));
  }
});

test("browser state goes stale on failed polls and recovers on success", () => {
  const live: TopologySnapshot = {
    status: "live",
    selfPeerId: "self",
    takenAt: at(0),
    peers: [
      {
        peerId: "a",
        nameLookup: "unregistered",
        hops: 1,
        reachable: true,
        observation: "fresh",
        lastSeen: at(0),
      },
    ],
  };
  assert.equal(nextTopologyState(undefined, null, NOW), null);
  assert.equal(nextTopologyState(null, live, NOW), live);

  const stale = nextTopologyState(live, null, NOW + 1_000);
  assert.equal(stale?.status, "stale");
  assert.equal(stale?.takenAt, live.takenAt);
  assert.equal(stale?.peers[0].observation, "fresh");
  assert.equal(stale?.peers[0].reachable, false);

  const older = nextTopologyState(stale, null, NOW + FRESHNESS_WINDOW_MS + 1);
  assert.equal(older?.peers[0].observation, "stale");
  assert.equal(older?.peers[0].lastSeen, at(0));
  assert.equal(nextTopologyState(older, live, NOW), live);
});
