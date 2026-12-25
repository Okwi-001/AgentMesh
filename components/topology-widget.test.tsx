import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { TopologySnapshot } from "@/lib/types";
import { TopologyWidget } from "./topology-widget";

const snapshot: TopologySnapshot = {
  status: "live",
  selfPeerId: "self",
  takenAt: new Date().toISOString(),
  peers: (["fresh", "stale", "unknown"] as const).map((observation) => ({
    peerId: observation,
    nameLookup: "failed",
    hops: 1,
    reachable: observation === "fresh",
    observation,
    lastSeen: observation === "unknown" ? undefined : new Date().toISOString(),
  })),
};
const render = (value: TopologySnapshot | null | undefined) =>
  renderToStaticMarkup(<TopologyWidget snapshot={value} />);

test("loading and unavailable are distinct", () => {
  assert.match(render(undefined), /Querying/);
  assert.match(render(null), /AXL node unavailable/);
});

test("each observation state is labelled", () => {
  const html = render(snapshot);
  assert.match(html, /1\/3 reachable/);
  for (const text of [">fresh<", ">stale<", ">unknown<", "no valid last-seen time", "name unavailable"]) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /Showing the last snapshot/);
});

test("a stale snapshot is visibly marked and claims no reachability", () => {
  const html = render({ ...snapshot, status: "stale" });
  assert.match(html, /Showing the last snapshot/);
  assert.doesNotMatch(html, /reachable/);
});
