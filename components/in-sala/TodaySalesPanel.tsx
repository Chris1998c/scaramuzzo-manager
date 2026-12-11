"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { X } from "lucide-react";
import FiscalDocumentCard from "@/components/cassa/FiscalDocumentCard";
import type { EmitReceiptView } from "@/lib/fiscal/fiscalDocumentTypes";
import type { TodaySaleRow } from "@/lib/cassa/listTodaySales";
import { todaySaleReceiptLabel } from "@/lib/cassa/todaySaleReceiptLabel";

type Props = {
  open: boolean;
  salonId: number | null;
  onClose: () => void;
};

function money(n: number) {
  return `${n.toFixed(2).replace(".", ",")} €`;
}

/** sales.date è wall-clock Europe/Rome (come In sala appuntamenti). */
function saleTimeHHmm(iso: unknown) {
  const s = String(iso || "");
  return s.length >= 16 ? s.slice(11, 16) : "—";
}

function paymentLabel(pm: string | null) {
  const p = String(pm ?? "").toLowerCase().trim();
  if (p === "cash") return "Contanti";
  if (p === "card") return "Carta";
  if (!p) return "—";
  return p.charAt(0).toUpperCase() + p.slice(1);
}

function toneClass(tone: ReturnType<typeof todaySaleReceiptLabel>["tone"]) {
  switch (tone) {
    case "ok":
      return "bg-emerald-500/15 text-emerald-200 border-emerald-500/30";
    case "error":
      return "bg-red-500/15 text-red-200 border-red-500/30";
    case "wait":
      return "bg-amber-500/15 text-amber-200 border-amber-500/30";
    default:
      return "bg-white/10 text-white/60 border-white/15";
  }
}

export default function TodaySalesPanel({ open, salonId, onClose }: Props) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [sales, setSales] = useState<TodaySaleRow[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [emitView, setEmitView] = useState<EmitReceiptView | null>(null);
  const [emitBusy, setEmitBusy] = useState(false);
  const [fiscalRefreshKey, setFiscalRefreshKey] = useState(0);

  const load = useCallback(async () => {
    if (!salonId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/cassa/today-sales?salon_id=${encodeURIComponent(String(salonId))}`,
        { cache: "no-store" },
      );
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || "Errore caricamento vendite");
      }
      setDay(typeof data.day === "string" ? data.day : null);
      setSales(Array.isArray(data.sales) ? data.sales : []);
      setSelectedId(null);
      setEmitView(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Errore di rete");
      setSales([]);
    } finally {
      setLoading(false);
    }
  }, [salonId]);

  // Lazy: fetch solo all'apertura del pannello (In sala resta leggera).
  useEffect(() => {
    if (!open || !salonId) return;
    void load();
  }, [open, salonId, load]);

  const onEmitReceiptChange = useCallback((view: EmitReceiptView | null) => {
    setEmitView(view);
  }, []);

  async function submitEmitFromHeader() {
    if (!selectedId || emitBusy) return;
    if (!emitView?.can_emit && !emitView?.can_retry) return;
    setEmitBusy(true);
    try {
      const res = await fetch("/api/cassa/emit-receipt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sale_id: selectedId }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        action?: string;
        job_id?: number;
        payment_label?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? "Errore emissione scontrino");
      }
      toast.success(
        data.action === "retry"
          ? `Riprova stampa accodata (job #${data.job_id})`
          : `Scontrino accodato (job #${data.job_id}) · ${data.payment_label ?? ""}`.trim(),
      );
      setFiscalRefreshKey((k) => k + 1);
      void load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Errore emissione scontrino");
    } finally {
      setEmitBusy(false);
    }
  }

  if (!open) return null;

  const selected = sales.find((s) => s.id === selectedId) ?? null;

  return (
    <div className="rounded-xl border border-white/[0.08] bg-scz-dark overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2.5 md:px-4 border-b border-white/[0.06]">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-white/90">Vendite di oggi</div>
          <div className="text-[11px] text-white/40 truncate">
            {day ? `Giorno ${day}` : "Salone selezionato"}
            {sales.length ? ` · ${sales.length} vendit${sales.length === 1 ? "a" : "e"}` : ""}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading || !salonId}
          className="h-8 px-2.5 rounded-lg border border-white/10 text-xs text-white/70 hover:bg-white/[0.06] disabled:opacity-50"
        >
          Aggiorna
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Chiudi lista vendite"
          className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-white/10 text-white/60 hover:bg-white/[0.06]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="px-3 py-3 md:px-4 space-y-3">
        {loading ? (
          <div className="text-sm text-white/45 py-4 text-center">Caricamento…</div>
        ) : error ? (
          <div className="text-sm text-red-300/90 py-2">{error}</div>
        ) : sales.length === 0 ? (
          <div className="text-sm text-white/45 py-4 text-center">
            Nessuna vendita registrata oggi per questo salone.
          </div>
        ) : (
          <ul className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.06] overflow-hidden">
            {sales.map((sale) => {
              const receipt = todaySaleReceiptLabel(sale.fiscal_status);
              const active = selectedId === sale.id;
              return (
                <li key={sale.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedId((cur) => {
                        const next = cur === sale.id ? null : sale.id;
                        setEmitView(null);
                        return next;
                      });
                    }}
                    className={`w-full text-left px-3 py-2.5 hover:bg-white/[0.04] transition-colors ${
                      active ? "bg-white/[0.06]" : ""
                    }`}
                  >
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span className="text-sm font-semibold tabular-nums text-[#f3d8b6]">
                        {saleTimeHHmm(sale.date)}
                      </span>
                      <span className="text-sm text-white/85 min-w-0 flex-1 truncate">
                        {sale.customer_name || "Cliente non indicato"}
                      </span>
                      <span className="text-sm font-semibold tabular-nums text-white">
                        {money(sale.total_amount)}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <span className="text-[11px] text-white/45">
                        {paymentLabel(sale.payment_method)}
                      </span>
                      <span
                        className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-medium ${toneClass(
                          receipt.tone,
                        )}`}
                      >
                        {receipt.label}
                      </span>
                      {!sale.appointment_id ? (
                        <span className="text-[10px] text-white/35">Senza appuntamento</span>
                      ) : null}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {selected ? (
          <div className="space-y-2 pt-1 border-t border-white/[0.06]">
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-xs font-medium text-white/50">
                Dettaglio vendita #{selected.id}
              </div>
              {selected.appointment_id ? (
                <button
                  type="button"
                  onClick={() =>
                    router.push(`/dashboard/cassa/${selected.appointment_id}`)
                  }
                  className="h-8 px-2.5 rounded-lg bg-[#c9b299]/90 text-black text-xs font-semibold hover:opacity-95"
                >
                  Apri in Cassa
                </button>
              ) : null}
              {emitView?.can_emit ? (
                <button
                  type="button"
                  disabled={emitBusy}
                  onClick={() => void submitEmitFromHeader()}
                  className="h-8 px-2.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 text-emerald-100 text-xs font-semibold hover:bg-emerald-500/25 disabled:opacity-50"
                  title={
                    emitView.payment
                      ? `${emitView.payment.label} · € ${emitView.payment.total_amount
                          .toFixed(2)
                          .replace(".", ",")}`
                      : undefined
                  }
                >
                  {emitBusy ? "Invio…" : "Emetti scontrino"}
                </button>
              ) : null}
              {emitView?.can_retry ? (
                <button
                  type="button"
                  disabled={emitBusy}
                  onClick={() => void submitEmitFromHeader()}
                  className="h-8 px-2.5 rounded-lg border border-amber-400/40 bg-amber-500/15 text-amber-50 text-xs font-semibold hover:bg-amber-500/25 disabled:opacity-50"
                >
                  {emitBusy ? "Invio…" : "Riprova stampa"}
                </button>
              ) : null}
            </div>
            <FiscalDocumentCard
              key={`${selected.id}-${fiscalRefreshKey}`}
              saleId={selected.id}
              onEmitReceiptChange={onEmitReceiptChange}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
