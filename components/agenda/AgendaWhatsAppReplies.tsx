"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { MessageCircle, X } from "lucide-react";

import { useActiveSalon } from "@/app/providers/ActiveSalonProvider";

type Reply = {
  id: number;
  bodyText: string;
  fromPhone: string;
  receivedAt: string;
  associationStatus: string;
  salonId: number | null;
  appointmentId: number | null;
  customerId?: string | null;
  customerFullName?: string | null;
  displayLine: string;
  readAt: string | null;
  alertDismissedAt: string | null;
  needsAssociation: boolean;
  appointmentLink: string | null;
};

function formatReceivedAt(iso: string): string {
  try {
    return new Intl.DateTimeFormat("it-IT", {
      dateStyle: "short",
      timeStyle: "short",
      timeZone: "Europe/Rome",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function replyDisplayLine(r: Reply): string {
  if (r.displayLine?.trim()) return r.displayLine;
  // Fallback se API vecchia senza displayLine
  if (r.customerFullName?.trim()) {
    return `${r.customerFullName.trim()} · “${r.bodyText.trim() || "—"}”`;
  }
  return `Numero non associato · ${r.fromPhone.trim() || "—"}`;
}

export default function AgendaWhatsAppReplies() {
  const { activeSalonId, role, isReady } = useActiveSalon();
  const [replies, setReplies] = useState<Reply[]>([]);
  const [alertRows, setAlertRows] = useState<Reply[]>([]);
  const [loading, setLoading] = useState(false);
  const [openList, setOpenList] = useState(false);

  const canUse = role === "coordinator" || role === "reception";

  const load = useCallback(async () => {
    if (!canUse || !isReady) return;
    setLoading(true);
    try {
      const qs =
        role === "coordinator" && activeSalonId != null
          ? `?salonId=${activeSalonId}`
          : "";
      const res = await fetch(`/api/agenda/whatsapp-replies${qs}`, {
        credentials: "include",
      });
      if (!res.ok) return;
      const json = (await res.json()) as {
        replies?: Reply[];
        alert?: Reply[];
      };
      setReplies(json.replies ?? []);
      setAlertRows(json.alert ?? []);
    } catch {
      /* ignore transient */
    } finally {
      setLoading(false);
    }
  }, [activeSalonId, canUse, isReady, role]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 45_000);
    return () => clearInterval(t);
  }, [load]);

  async function dismissAlert(id: number) {
    const qs =
      role === "coordinator" && activeSalonId != null
        ? `?salonId=${activeSalonId}`
        : "";
    await fetch(`/api/agenda/whatsapp-replies/${id}/dismiss-alert${qs}`, {
      method: "POST",
      credentials: "include",
    });
    setAlertRows((prev) => prev.filter((r) => r.id !== id));
    // Lista non letti resta: non tocchiamo readAt in stato locale oltre alert
    setReplies((prev) =>
      prev.map((r) =>
        r.id === id
          ? { ...r, alertDismissedAt: new Date().toISOString() }
          : r,
      ),
    );
  }

  async function markRead(id: number) {
    const qs =
      role === "coordinator" && activeSalonId != null
        ? `?salonId=${activeSalonId}`
        : "";
    await fetch(`/api/agenda/whatsapp-replies/${id}/mark-read${qs}`, {
      method: "POST",
      credentials: "include",
    });
    const now = new Date().toISOString();
    setReplies((prev) =>
      prev.map((r) =>
        r.id === id ? { ...r, readAt: now, alertDismissedAt: now } : r,
      ),
    );
    setAlertRows((prev) => prev.filter((r) => r.id !== id));
  }

  if (!canUse || !isReady) return null;

  const unreadCount = replies.filter((r) => !r.readAt).length;
  const latestAlert = alertRows[0] ?? null;

  return (
    <div className="shrink-0 space-y-1.5">
      {latestAlert ? (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 flex items-start gap-2">
          <MessageCircle
            size={16}
            className="mt-0.5 shrink-0 text-amber-300/95"
          />
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-bold uppercase tracking-wide text-amber-200/95">
              Risposta WhatsApp
              {latestAlert.needsAssociation ? " · Da associare" : ""}
            </p>
            <p className="text-xs text-[#f3d8b6]/95 truncate">
              {replyDisplayLine(latestAlert)}
            </p>
            {!latestAlert.customerFullName && latestAlert.bodyText.trim() ? (
              <p className="text-xs text-[#f3d8b6]/75 truncate">
                «{latestAlert.bodyText}»
              </p>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setOpenList(true);
              }}
              className="mt-1 text-[10px] font-semibold uppercase tracking-wide text-amber-200/80 hover:text-amber-100"
            >
              Apri lista
            </button>
          </div>
          <button
            type="button"
            aria-label="Chiudi avviso"
            onClick={() => void dismissAlert(latestAlert.id)}
            className="shrink-0 rounded-md p-1 text-amber-200/70 hover:bg-amber-500/20 hover:text-amber-100"
          >
            <X size={14} />
          </button>
        </div>
      ) : null}

      <div className="rounded-xl border border-white/10 bg-scz-dark/95 px-2 py-1.5 md:px-3">
        <button
          type="button"
          onClick={() => setOpenList((v) => !v)}
          className="w-full flex items-center justify-between gap-2 text-left"
        >
          <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-[#f3d8b6]/85">
            <MessageCircle size={13} />
            Risposte WhatsApp
            {unreadCount > 0 ? (
              <span className="rounded-md bg-amber-500/25 px-1.5 py-0.5 text-amber-200">
                {unreadCount} non lett
                {unreadCount === 1 ? "o" : "i"}
              </span>
            ) : null}
          </span>
          <span className="text-[10px] text-white/45">
            {openList ? "Nascondi" : "Mostra"}
            {loading ? "…" : ""}
          </span>
        </button>

        {openList ? (
          <ul className="mt-2 max-h-48 overflow-y-auto divide-y divide-white/8">
            {replies.length === 0 ? (
              <li className="py-2 text-xs text-white/45">Nessuna risposta</li>
            ) : (
              replies.map((r) => (
                <li
                  key={r.id}
                  className={`py-2 flex flex-col gap-1 ${!r.readAt ? "bg-amber-500/5" : ""}`}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[10px] font-semibold text-white/55">
                      {formatReceivedAt(r.receivedAt)}
                    </span>
                    {r.needsAssociation ? (
                      <span className="text-[10px] font-bold uppercase tracking-wide text-amber-300/90">
                        Da associare
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs text-[#f3d8b6]/95 whitespace-pre-wrap break-words">
                    {replyDisplayLine(r)}
                  </p>
                  {!r.customerFullName && r.bodyText.trim() ? (
                    <p className="text-xs text-[#f3d8b6]/75 whitespace-pre-wrap break-words">
                      «{r.bodyText}»
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2">
                    {r.appointmentLink ? (
                      <Link
                        href={r.appointmentLink}
                        className="text-[10px] font-semibold uppercase tracking-wide text-emerald-300/90 hover:text-emerald-200"
                      >
                        Apri appuntamento
                      </Link>
                    ) : null}
                    {!r.readAt ? (
                      <button
                        type="button"
                        onClick={() => void markRead(r.id)}
                        className="text-[10px] font-semibold uppercase tracking-wide text-white/50 hover:text-white/80"
                      >
                        Segna letto
                      </button>
                    ) : (
                      <span className="text-[10px] text-white/35">Letto</span>
                    )}
                  </div>
                </li>
              ))
            )}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
