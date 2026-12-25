import { NextResponse } from "next/server";
import { getTopologySnapshot } from "@/lib/axl/topology";

export const dynamic = "force-dynamic";

/** topology is null until the AXL node has answered once; see its status field. */
export async function GET() {
  return NextResponse.json({ topology: await getTopologySnapshot() });
}
