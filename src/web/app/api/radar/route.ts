import { NextResponse } from "next/server";
import { generateBattlePlanRadar } from "../../../../proactive/battlePlanRadar.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const snapshot = await generateBattlePlanRadar();
    return NextResponse.json({ success: true, data: snapshot });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
