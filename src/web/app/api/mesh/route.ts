import { NextResponse } from "next/server";
import {
  getWifiMeshInfo,
  rotateMeshPin,
  verifyMeshPin,
  listDropZoneItems,
  addDropZoneItem,
  deleteDropZoneItem,
} from "../../../../network/wifiMesh.js";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json({
      success: true,
      data: {
        mesh: getWifiMeshInfo(3000),
        dropZone: listDropZoneItems(30),
      },
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      action?: string;
      pin?: string;
      sender?: "phone" | "laptop";
      kind?: "text" | "link" | "file";
      title?: string;
      content?: string;
      fileName?: string;
      base64Data?: string;
      id?: string;
    };

    switch (body.action) {
      case "rotate_pin": {
        return NextResponse.json({ success: true, data: { pin: rotateMeshPin(), mesh: getWifiMeshInfo(3000) } });
      }
      case "verify_pin": {
        return NextResponse.json({ success: true, data: { valid: verifyMeshPin(body.pin ?? "") } });
      }
      case "drop": {
        if (!body.content?.trim() && !body.base64Data) {
          return NextResponse.json({ success: false, error: "content or file required" }, { status: 400 });
        }
        const item = addDropZoneItem({
          sender: body.sender === "phone" ? "phone" : "laptop",
          kind: body.kind ?? (body.base64Data ? "file" : /^https?:\/\//i.test(body.content ?? "") ? "link" : "text"),
          title: body.title,
          content: body.content ?? body.fileName ?? "",
          fileName: body.fileName,
          base64Data: body.base64Data,
        });
        return NextResponse.json({ success: true, data: item });
      }
      case "delete_drop": {
        if (!body.id) return NextResponse.json({ success: false, error: "id required" }, { status: 400 });
        return NextResponse.json({ success: true, data: { deleted: deleteDropZoneItem(body.id) } });
      }
      default:
        return NextResponse.json({ success: false, error: `Unknown action: ${String(body.action)}` }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
