import { NextResponse } from "next/server";

import { getUserAccess } from "@/lib/getUserAccess";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  listWhatsAppInboundRepliesForViewer,
  unreadAlertReplies,
  unreadListReplies,
} from "@/lib/whatsapp/listWhatsAppInboundReplies";

export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const access = await getUserAccess(req);
    if (access.role !== "coordinator" && access.role !== "reception") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const url = new URL(req.url);
    const salonRaw = url.searchParams.get("salonId");
    const salonId =
      salonRaw && /^\d+$/.test(salonRaw) ? Number(salonRaw) : null;

    const activeSalonId =
      access.role === "reception"
        ? (access.staffSalonId ?? access.defaultSalonId)
        : salonId ?? access.defaultSalonId;

    if (
      access.role === "coordinator" &&
      activeSalonId != null &&
      !access.allowedSalonIds.includes(activeSalonId)
    ) {
      return NextResponse.json({ error: "Forbidden salon" }, { status: 403 });
    }

    const replies = await listWhatsAppInboundRepliesForViewer(
      supabaseAdmin,
      access,
      activeSalonId,
    );

    return NextResponse.json({
      replies,
      alert: unreadAlertReplies(replies),
      unread: unreadListReplies(replies),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Errore";
    if (msg === "Not authenticated") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    console.error("[whatsapp-replies] GET", e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
