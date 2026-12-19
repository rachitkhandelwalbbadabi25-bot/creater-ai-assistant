import { NextRequest, NextResponse } from "next/server";
import { advancedCuaEngine } from "../../../../../cua/cuaEngine.js";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    ok: true,
    aborted: advancedCuaEngine.isAborted(),
  });
}

export async function POST(req: NextRequest) {
  let reason = "User emergency kill switch";
  try {
    const body = (await req.json()) as { reason?: string; reset?: boolean };
    if (body?.reset) {
      advancedCuaEngine.resetAbort();
      return NextResponse.json({ ok: true, aborted: false, reset: true });
    }
    if (typeof body?.reason === "string" && body.reason.trim()) {
      reason = body.reason.trim();
    }
  } catch {
    // Empty body is valid for instant abort
  }

  advancedCuaEngine.abortAll(reason);
  return NextResponse.json({
    ok: true,
    aborted: true,
    reason,
  });
}
