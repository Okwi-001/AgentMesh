"use client";

import { Network } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn, relativeTime, shorten } from "@/lib/utils";
import type { TopologyPeer, TopologySnapshot } from "@/lib/types";

const OBSERVATION_VISUAL: Record<
  TopologyPeer["observation"],
  { dot: string; badge: "success" | "warning" | "default" }
> = {
  fresh: { dot: "bg-success", badge: "success" },
  stale: { dot: "bg-warning", badge: "warning" },
  unknown: { dot: "bg-foreground-dim", badge: "default" },
};

/** undefined while the first poll is pending, null when AXL never answered. */
export function TopologyWidget({
  snapshot,
}: {
  snapshot: TopologySnapshot | null | undefined;
}) {
  const isStale = snapshot?.status === "stale";
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-gensyn" />
          <span className="font-mono text-xs uppercase tracking-wider text-foreground-muted">
            AXL mesh
          </span>
        </div>
        {snapshot && (
          <Badge variant={isStale ? "warning" : "gensyn"}>
            {isStale
              ? "stale"
              : `${snapshot.peers.filter((p) => p.reachable).length}/${snapshot.peers.length} reachable`}
          </Badge>
        )}
      </div>
      {!snapshot ? (
        <div className="mt-4 text-center font-mono text-xs text-foreground-dim">
          {snapshot === undefined ? "Querying GET /topology…" : "AXL node unavailable. Retrying…"}
        </div>
      ) : (
        <div className="mt-3 space-y-2">
          {isStale && (
            <div
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
            >
              AXL node unavailable. Showing the last snapshot from{" "}
              {relativeTime(snapshot.takenAt)}.
            </div>
          )}
          <div className="flex items-center gap-2 rounded-md border border-gensyn/30 bg-gensyn-soft/30 px-3 py-2">
            <span
              className={cn("h-2 w-2 rounded-full", isStale ? "bg-foreground-dim" : "bg-gensyn")}
            />
            <div className="flex-1">
              <div className="font-mono text-xs text-foreground">self</div>
              <div className="font-mono text-[10px] text-foreground-dim">
                {shorten(snapshot.selfPeerId, 8, 6)}
              </div>
            </div>
          </div>
          {snapshot.peers.map((peer) => (
            <div
              key={peer.peerId}
              className="flex items-center gap-2 rounded-md border border-border bg-card-elevated px-3 py-2"
            >
              <span
                className={cn(
                  "h-2 w-2 rounded-full",
                  !isStale && !peer.reachable && peer.observation !== "stale"
                    ? "bg-danger"
                    : OBSERVATION_VISUAL[peer.observation].dot
                )}
              />
              <div className="flex-1">
                <div className="font-mono text-xs text-foreground">
                  {peer.agentName ?? (peer.nameLookup === "failed" ? "name unavailable" : "anon")}
                </div>
                <div className="font-mono text-[10px] text-foreground-dim">
                  {shorten(peer.peerId, 8, 6)} · {peer.hops} hop
                  {peer.hops === 1 ? "" : "s"}
                </div>
                <div className="font-mono text-[10px] text-foreground-dim">
                  {!isStale && `${peer.reachable ? "reachable" : "not reachable"} · `}
                  {peer.observation !== "unknown" && peer.lastSeen
                    ? `seen ${relativeTime(peer.lastSeen)}`
                    : "no valid last-seen time"}
                </div>
              </div>
              <Badge variant={OBSERVATION_VISUAL[peer.observation].badge}>
                {peer.observation}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
