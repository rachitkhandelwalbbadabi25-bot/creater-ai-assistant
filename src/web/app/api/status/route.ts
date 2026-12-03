import { NextResponse } from "next/server";
import { getAppStats } from "@utils/stats.js";
import { getSystemInfo } from "@tools/laptop/system.js";
import { initDatabase } from "@memory/db.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    initDatabase();
    const [systemInfo, appStats] = await Promise.all([
      getSystemInfo(),
      getAppStats(),
    ]);
    return NextResponse.json({
      success: true,
      data: {
        system: systemInfo,
        stats: appStats,
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
