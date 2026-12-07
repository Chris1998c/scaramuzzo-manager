"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

type LiveItem = {
  staff_id: number;
  staff_name: string;
  status: "in" | "out";
  next_action: "in" | "out";
  is_self: boolean;
};

export default function PresenzeManualClock({ salonId }: { salonId: number }) {
  const [items, setItems] = useState<LiveItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyStaffId, setBusyStaffId] = useState<number | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/attendance/live-status?salon_id=${salonId}`, {
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        items?: LiveItem[];
      };
      if (!res.ok) throw new Error(json.error || "Errore caricamento stati");
      setItems(Array.isArray(json.items) ? json.items : []);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Errore stati presenza");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [salonId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function punch(item: LiveItem) {
    if (busyStaffId != null) return;
    setBusyStaffId(item.staff_id);
    try {
      const res = await fetch("/api/attendance/clock", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          staff_id: item.staff_id,
          salon_id: salonId,
          expected_type: item.next_action,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        status?: "in" | "out";
        code?: string;
      };
      if (!res.ok) {
        toast.error(json.error || "Timbratura non riuscita");
        if (json.code === "wrong_state" || json.code === "too_soon") {
          await reload();
        }
        return;
      }
      toast.success(
        json.status === "in" ? "Entrata registrata" : "Uscita registrata",
      );
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Errore di rete");
    } finally {
      setBusyStaffId(null);
    }
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-white/10 bg-scz-dark">
      <div className="border-b border-white/10 bg-black/20 px-5 py-3.5 flex items-center justify-between gap-3">
        <div>
          <div className="text-xs font-medium text-white/40">Timbratura manuale</div>
          <p className="mt-0.5 text-[11px] text-[#c9b299]/80">
            Ora del server · provenienza Reception · stesso registro Team App
          </p>
        </div>
        <button
          type="button"
          onClick={() => void reload()}
          className="rounded-lg border border-white/10 bg-black/30 px-3 py-1.5 text-[11px] font-semibold text-[#f3d8b6] hover:bg-white/[0.06]"
        >
          Aggiorna
        </button>
      </div>

      {loading ? (
        <div className="px-5 py-8 text-center text-sm text-white/40">Caricamento…</div>
      ) : items.length === 0 ? (
        <div className="px-5 py-8 text-center text-sm text-[#c9b299]">
          Nessun collaboratore attivo per questo salone.
        </div>
      ) : (
        <ul className="divide-y divide-[#5c3a21]/30">
          {items.map((item) => {
            const busy = busyStaffId === item.staff_id;
            const label =
              item.next_action === "in" ? "Registra entrata" : "Registra uscita";
            return (
              <li
                key={item.staff_id}
                className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-[#f3d8b6]">
                    {item.staff_name}
                    {item.is_self ? (
                      <span className="ml-2 text-[10px] font-bold uppercase tracking-wide text-white/35">
                        tu
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-1">
                    {item.status === "in" ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-bold text-emerald-200/95">
                        Dentro
                      </span>
                    ) : (
                      <span className="inline-flex rounded-full border border-white/10 bg-black/25 px-2.5 py-1 text-[11px] font-bold text-[#c9b299]/90">
                        Fuori
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyStaffId != null}
                  onClick={() => void punch(item)}
                  className={[
                    "shrink-0 rounded-xl px-4 py-2 text-xs font-bold transition-colors",
                    item.next_action === "in"
                      ? "border border-emerald-500/40 bg-emerald-500/15 text-emerald-100 hover:bg-emerald-500/25"
                      : "border border-amber-500/40 bg-amber-500/15 text-amber-100 hover:bg-amber-500/25",
                    busyStaffId != null && !busy ? "opacity-40" : "",
                    busy ? "opacity-70 cursor-wait" : "",
                  ].join(" ")}
                >
                  {busy ? "Registrazione…" : label}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
