// app/dashboard/cassa/[appointmentId]/page.tsx
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabaseClient";
import { fetchCashServices } from "@/lib/servicesCatalog";
import { agendaVisualFromServiceRow } from "@/lib/agendaServiceVisual";
import Link from "next/link";
import {
  sczBtnGhost,
  sczBtnPrimary,
  sczField,
} from "@/components/ui/PageHeader";
import {
  CASSA_STOCK_INSUFFICIENT_CODE,
  formatCassaStockInsufficientMessage,
} from "@/lib/cassa/cassaStockError";
import {
  EPSON_FISCAL_PERIOD_INACTIVE_CODE,
  EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
  EPSON_STATUS_UNVERIFIABLE_MESSAGE,
} from "@/lib/fiscal/epsonFiscalPeriod";
import { cassaCloseSuccessToast } from "@/lib/cassa/cassaCloseSuccessToast";
import { toast } from "sonner";
import FiscalDocumentCard from "@/components/cassa/FiscalDocumentCard";
import {
  canAddCashProduct,
  cashProductStockLabel,
  cashProductStockStatus,
  fetchCashProductsForSalon,
  validateCartProductStock,
  type CashCatalogProduct,
} from "@/lib/cassa/cashProductStock";
import {
  parseMoneyInput,
  roundCents,
} from "@/lib/cassa/cassaLinePricing";
import {
  clearCassaCheckoutDraft,
  cloudPayloadToLocalDraft,
  findLocalCassaCheckoutDraftForAppointment,
  mergeCassaDraftWithAppointmentServices,
  writeCassaCheckoutDraft,
  type CassaDraftKeyParts,
  type CassaDraftSaveStatus,
} from "@/lib/cassa/cassaCheckoutDraft";
import {
  deleteCassaCheckoutDraft,
  fetchCassaCheckoutDraft,
  putCassaCheckoutDraft,
} from "@/lib/cassa/cassaCheckoutDraftRemote";
import { fetchActiveStaffListForSalon } from "@/lib/staffForSalon";
import ClientTimelinePanel from "@/app/dashboard/clienti/[id]/ClientTimelinePanel";

/* =======================
   TYPES
======================= */

type PaymentMethod = "cash" | "card";

type CashStaffOption = { id: number; name: string };

type CashItem = {
  kind: "service" | "product";
  id: number;
  name: string;
  /** Prezzo unitario vendita (modificabile). */
  unitPrice: number;
  /** Prezzo listino di riferimento (catalogo / salvato). */
  listPrice: number;
  qty: number;
  /** Collaboratore effettivo (righe servizio) — salvato come ID. */
  staffId: number | null;
  /** Accento tipo servizio (palette Agenda), solo kind=service */
  accentHex?: string;
};

type CassaStatusResponse = {
  ok: boolean;
  is_open: boolean;
  salon?: { id: number; name: string | null };
  session?: any | null;
  totals?: any | null;
  error?: string;
};

const round2 = (n: number) => roundCents(n);
const clamp = (n: number, min: number, max: number) =>
  Math.min(max, Math.max(min, n));
const toNum = (v: any, fb = 0) => (Number.isFinite(Number(v)) ? Number(v) : fb);

function lineGross(it: CashItem): number {
  return round2(Math.max(0, it.unitPrice) * Math.max(1, Math.trunc(it.qty)));
}

/* =======================
   PAGE
======================= */

export default function CassaPage() {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const params = useParams<{ appointmentId: string }>();
  const appointmentId = Number(params?.appointmentId);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>("");

  const [appointment, setAppointment] = useState<any>(null);
  const [customer, setCustomer] = useState<any>(null);

  const [services, setServices] = useState<any[]>([]);
  const [products, setProducts] = useState<CashCatalogProduct[]>([]);
  const [staffOptions, setStaffOptions] = useState<CashStaffOption[]>([]);

  const [items, setItems] = useState<CashItem[]>([]);
  /** Evita che un secondo load (es. React Strict Mode in dev) sovrascriva il carrello con solo i servizi da appuntamento. */
  const initialCartSeededForAppointmentRef = useRef<number | null>(null);
  /** Dopo hydrate (seed o bozza): abilita persistenza cloud. */
  const cartHydratedRef = useRef(false);
  const saleLockedRef = useRef(false);
  const draftCtxRef = useRef<CassaDraftKeyParts | null>(null);
  /** ISO updated_at server dell'ultima bozza nota (conflitto optimistic). */
  const draftBaseUpdatedAtRef = useRef<string | null>(null);
  /** Service ID Agenda all'ultimo sync bozza (anti-perdita aggiunte Cassa). */
  const agendaLinkedServiceIdsRef = useRef<number[]>([]);
  const draftPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftPersistInFlightRef = useRef(false);
  const draftPersistQueuedRef = useRef(false);
  const draftPersistKeepaliveRef = useRef(false);
  const draftPersistTailRef = useRef<Promise<void>>(Promise.resolve());
  const itemsRef = useRef<CashItem[]>([]);
  const paymentMethodRef = useRef<PaymentMethod>("cash");
  const globalDiscountEurRef = useRef(0);
  const globalDiscountPctRef = useRef<number | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("cash");
  /** Sconto cassa in € (fonte di verità per il totale). */
  const [globalDiscountEur, setGlobalDiscountEur] = useState(0);
  /** % opzionale: se valorizzata scrive l’importo in `globalDiscountEur`. */
  const [globalDiscountPct, setGlobalDiscountPct] = useState<number | null>(
    null,
  );
  const [draftSaveStatus, setDraftSaveStatus] =
    useState<CassaDraftSaveStatus>("idle");
  const [historyOpen, setHistoryOpen] = useState(false);

  const [closing, setClosing] = useState(false);
  /** Tempi load (ms) per collaudo velocità — console + UI soft. */
  const [loadPerfMs, setLoadPerfMs] = useState<{
    linesReady: number | null;
    catalogsReady: number | null;
  }>({ linesReady: null, catalogsReady: null });

  // Cassa status
  const [cassaLoading, setCassaLoading] = useState(false);
  const [cassa, setCassa] = useState<CassaStatusResponse | null>(null);

  // Open cassa UI
  const [openingCash, setOpeningCash] = useState<number>(0);
  const [opening, setOpening] = useState(false);

  /** Allineato a cash_sessions.printer_enabled: se true richiede Print Bridge + job fiscale */
  const [printerEnabled, setPrinterEnabled] = useState(true);
  /** Stato periodo fiscale Epson (Print Bridge); null = non ancora verificato. */
  const [epsonPeriod, setEpsonPeriod] = useState<{
    kind: "active" | "inactive" | "unverifiable";
    message: string | null;
    checking: boolean;
  } | null>(null);

  itemsRef.current = items;
  paymentMethodRef.current = paymentMethod;
  globalDiscountEurRef.current = globalDiscountEur;
  globalDiscountPctRef.current = globalDiscountPct;

  function applyRemoteDraftToCart(remote: {
    updated_at: string;
    payload: {
      items: CashItem[];
      paymentMethod: PaymentMethod;
      globalDiscountEur: number;
      globalDiscountPct: number | null;
    };
  }) {
    draftBaseUpdatedAtRef.current = remote.updated_at;
    itemsRef.current = remote.payload.items as CashItem[];
    paymentMethodRef.current = remote.payload.paymentMethod;
    globalDiscountEurRef.current = remote.payload.globalDiscountEur;
    globalDiscountPctRef.current = remote.payload.globalDiscountPct;
    setItems(remote.payload.items as CashItem[]);
    setPaymentMethod(remote.payload.paymentMethod);
    setGlobalDiscountEur(remote.payload.globalDiscountEur);
    setGlobalDiscountPct(remote.payload.globalDiscountPct);
  }

  async function persistCheckoutDraftNow(opts?: {
    keepalive?: boolean;
  }): Promise<void> {
    const ctx = draftCtxRef.current;
    if (!ctx || !cartHydratedRef.current || saleLockedRef.current) return;
    if (opts?.keepalive) draftPersistKeepaliveRef.current = true;
    // Sempre marca dirty: anche se c'è un PUT in volo, l'ultima modifica deve uscire.
    draftPersistQueuedRef.current = true;

    if (draftPersistInFlightRef.current) {
      await draftPersistTailRef.current;
      return;
    }

    let resolveTail!: () => void;
    draftPersistTailRef.current = new Promise<void>((r) => {
      resolveTail = r;
    });
    draftPersistInFlightRef.current = true;

    try {
      while (
        draftPersistQueuedRef.current &&
        !saleLockedRef.current &&
        draftCtxRef.current
      ) {
        draftPersistQueuedRef.current = false;
        const activeCtx = draftCtxRef.current;
        const useKeepalive = draftPersistKeepaliveRef.current;
        draftPersistKeepaliveRef.current = false;
        setDraftSaveStatus("saving");

        // Mirror locale subito (anche se il cloud fallisce le modifiche restano).
        writeCassaCheckoutDraft({
          userId: activeCtx.userId,
          salonId: activeCtx.salonId,
          appointmentId: activeCtx.appointmentId,
          items: itemsRef.current,
          paymentMethod: paymentMethodRef.current,
          globalDiscountEur: globalDiscountEurRef.current,
          globalDiscountPct: globalDiscountPctRef.current,
          agendaLinkedServiceIds: agendaLinkedServiceIdsRef.current,
        });

        try {
          const result = await putCassaCheckoutDraft({
            appointmentId: activeCtx.appointmentId,
            salonId: activeCtx.salonId,
            items: itemsRef.current,
            paymentMethod: paymentMethodRef.current,
            globalDiscountEur: globalDiscountEurRef.current,
            globalDiscountPct: globalDiscountPctRef.current,
            agendaLinkedServiceIds: agendaLinkedServiceIdsRef.current,
            baseUpdatedAt: draftBaseUpdatedAtRef.current,
            keepalive: useKeepalive,
          });
          if (saleLockedRef.current) {
            setDraftSaveStatus("idle");
            break;
          }
          if (!result.ok) {
            setDraftSaveStatus("conflict");
            toast.message("Bozza aggiornata da un'altra postazione", {
              description:
                "Caricata la versione più recente; le modifiche locali non l'hanno sovrascritta.",
            });
            const linked = result.draft.payload.agendaLinkedServiceIds;
            agendaLinkedServiceIdsRef.current = Array.isArray(linked)
              ? linked.map(Number).filter((n) => Number.isFinite(n) && n > 0)
              : agendaLinkedServiceIdsRef.current;
            applyRemoteDraftToCart({
              updated_at: result.draft.updated_at,
              payload: {
                items: result.draft.payload.items as CashItem[],
                paymentMethod: result.draft.payload.paymentMethod,
                globalDiscountEur: result.draft.payload.globalDiscountEur,
                globalDiscountPct: result.draft.payload.globalDiscountPct,
              },
            });
            clearCassaCheckoutDraft(activeCtx);
            writeCassaCheckoutDraft(
              cloudPayloadToLocalDraft(result.draft.payload, activeCtx),
            );
            break;
          }
          draftBaseUpdatedAtRef.current = result.draft.updated_at;
          const linkedOk = result.draft.payload.agendaLinkedServiceIds;
          if (Array.isArray(linkedOk)) {
            agendaLinkedServiceIdsRef.current = linkedOk
              .map(Number)
              .filter((n) => Number.isFinite(n) && n > 0);
          }
          clearCassaCheckoutDraft(activeCtx);
          writeCassaCheckoutDraft(
            cloudPayloadToLocalDraft(result.draft.payload, activeCtx),
          );
          setDraftSaveStatus("saved");
        } catch (e) {
          console.error("[cassa] draft persist failed", e);
          // Conserva modifiche locali; segnala conto non confermato sul server.
          draftPersistQueuedRef.current = true;
          if (!saleLockedRef.current) setDraftSaveStatus("error");
          break;
        }
      }
    } finally {
      draftPersistInFlightRef.current = false;
      resolveTail();
      // Se durante il resolveTail qualcuno ha rimarcato dirty, riparti.
      if (
        draftPersistQueuedRef.current &&
        !saleLockedRef.current &&
        cartHydratedRef.current
      ) {
        void persistCheckoutDraftNow({
          keepalive: draftPersistKeepaliveRef.current,
        });
      }
    }
  }

  function schedulePersistCheckoutDraft() {
    if (!cartHydratedRef.current || saleLockedRef.current) return;
    if (draftPersistTimerRef.current) clearTimeout(draftPersistTimerRef.current);
    draftPersistTimerRef.current = setTimeout(() => {
      draftPersistTimerRef.current = null;
      void persistCheckoutDraftNow();
    }, 350);
  }

  /* =======================
     LOAD DATA & AUTO-FILL
  ======================= */

  async function refreshCassaStatus(salonId: number) {
    setCassaLoading(true);
    try {
      const res = await fetch(
        `/api/cassa/status?salon_id=${encodeURIComponent(String(salonId))}`,
        {
          method: "GET",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
        },
      );
      const data = (await res.json()) as CassaStatusResponse;
      if (!res.ok)
        throw new Error((data as any)?.error || "Errore status cassa");
      setCassa(data);
    } catch (e: any) {
      setCassa({
        ok: false,
        is_open: false,
        error: e?.message || "Errore status cassa",
      });
    } finally {
      setCassaLoading(false);
    }
  }

  async function refreshEpsonPeriodStatus(opts?: { toastOnActive?: boolean }) {
    setEpsonPeriod((prev) => ({
      kind: prev?.kind ?? "unverifiable",
      message: prev?.message ?? null,
      checking: true,
    }));
    try {
      const sid = Number(appointment?.salon_id);
      const q =
        Number.isFinite(sid) && sid > 0
          ? `?salon_id=${encodeURIComponent(String(sid))}`
          : "";
      const res = await fetch(`/api/print-bridge/epson-status${q}`, {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      const data = (await res.json()) as {
        kind?: "active" | "inactive" | "unverifiable";
        message?: string | null;
        error?: string;
      };
      if (!res.ok && !data.kind) {
        setEpsonPeriod({
          kind: "unverifiable",
          message: EPSON_STATUS_UNVERIFIABLE_MESSAGE,
          checking: false,
        });
        return;
      }
      const kind = data.kind ?? "unverifiable";
      const message =
        kind === "inactive"
          ? EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE
          : kind === "unverifiable"
            ? EPSON_STATUS_UNVERIFIABLE_MESSAGE
            : null;
      setEpsonPeriod({ kind, message, checking: false });
      if (kind === "active" && opts?.toastOnActive) {
        toast.success("Stampante pronta: puoi chiudere il conto");
      }
    } catch {
      setEpsonPeriod({
        kind: "unverifiable",
        message: EPSON_STATUS_UNVERIFIABLE_MESSAGE,
        checking: false,
      });
    }
  }

useEffect(() => {
  let cancelled = false;
  cartHydratedRef.current = false;
  saleLockedRef.current = false;
  draftCtxRef.current = null;
  setHistoryOpen(false);

  async function load() {
    const t0 =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    setLoading(true);
    setError("");
    setLoadPerfMs({ linesReady: null, catalogsReady: null });

    if (!Number.isFinite(appointmentId)) {
      setError("ID appuntamento non valido");
      setLoading(false);
      return;
    }

    const [{ data: authData }, apptRes] = await Promise.all([
      supabase.auth.getUser(),
      supabase
        .from("appointments")
        .select(
          `
        id, salon_id, customer_id, staff_id, status, sale_id,
        appointment_services (
          id,
          service_id,
          staff_id,
          price,
          service:service_id (
            id,
            name,
            category_id,
            service_categories ( id, name )
          )
        )
      `,
        )
        .eq("id", appointmentId)
        .single(),
    ]);

    const a = apptRes.data;
    const aErr = apptRes.error;
    const userId = authData?.user?.id ? String(authData.user.id) : "";

    if (aErr || !a) {
      setError("Appuntamento non trovato");
      setLoading(false);
      return;
    }

    if (cancelled) return;

    const salonId = Number(a.salon_id);
    const asRows: any[] = Array.isArray(a.appointment_services)
      ? a.appointment_services
      : [];
    const headerStaffId = toNum(a.staff_id, 0) > 0 ? Number(a.staff_id) : null;
    const linkedSaleIdEarly = Number(a.sale_id);
    const alreadySold =
      Number.isFinite(linkedSaleIdEarly) && linkedSaleIdEarly > 0;

    setAppointment(a);

    if (userId && Number.isFinite(salonId) && salonId > 0) {
      draftCtxRef.current = {
        userId,
        salonId,
        appointmentId,
      };
    } else {
      draftCtxRef.current = null;
    }

    saleLockedRef.current = alreadySold;
    draftBaseUpdatedAtRef.current = null;
    setDraftSaveStatus("idle");
    if (alreadySold && draftCtxRef.current) {
      clearCassaCheckoutDraft(draftCtxRef.current);
      void deleteCassaCheckoutDraft({
        appointmentId,
        salonId,
      }).catch(() => {});
    }

    // Righe editabili subito (senza attendere cataloghi / status cassa)
    if (initialCartSeededForAppointmentRef.current !== appointmentId) {
      initialCartSeededForAppointmentRef.current = appointmentId;

      const appointmentSeeds = asRows.map((as: any) => {
        const saved = toNum(as.price, 0);
        const unitPrice = saved > 0 ? saved : 0;
        const lineStaff =
          toNum(as.staff_id, 0) > 0 ? Number(as.staff_id) : headerStaffId;
        return {
          service_id: Number(as.service_id),
          name: String(as.service?.name ?? "Servizio"),
          unitPrice,
          listPrice: unitPrice,
          staffId: lineStaff,
          accentHex: agendaVisualFromServiceRow(as.service ?? {}).accent,
        };
      });

      let draftItems: CashItem[] | null = null;
      let draftPayment: PaymentMethod = "cash";
      let draftDiscEur = 0;
      let draftDiscPct: number | null = null;
      let draftAgendaLinked: number[] | null = null;
      let migratedFromLocal = false;
      let hadRemoteDraft = false;
      let mergeNeedsPersist = false;

      if (!alreadySold && draftCtxRef.current && Number.isFinite(salonId) && salonId > 0) {
        try {
          const remote = await fetchCassaCheckoutDraft({
            appointmentId,
            salonId,
          });
          if (remote.draft) {
            hadRemoteDraft = true;
            draftBaseUpdatedAtRef.current = remote.draft.updated_at;
            draftItems = remote.draft.payload.items as CashItem[];
            draftPayment = remote.draft.payload.paymentMethod;
            draftDiscEur = remote.draft.payload.globalDiscountEur;
            draftDiscPct = remote.draft.payload.globalDiscountPct;
            draftAgendaLinked = Array.isArray(
              remote.draft.payload.agendaLinkedServiceIds,
            )
              ? remote.draft.payload.agendaLinkedServiceIds!
              : null;
          }
        } catch (e) {
          console.error("[cassa] draft cloud load failed", e);
        }

        if (!draftItems) {
          const local = findLocalCassaCheckoutDraftForAppointment(
            salonId,
            appointmentId,
            draftCtxRef.current.userId,
          );
          if (local) {
            draftItems = local.items as CashItem[];
            draftPayment = local.paymentMethod;
            draftDiscEur = local.globalDiscountEur;
            draftDiscPct = local.globalDiscountPct;
            draftAgendaLinked = Array.isArray(local.agendaLinkedServiceIds)
              ? local.agendaLinkedServiceIds
              : null;
            migratedFromLocal = true;
          }
        }
      }

      if (draftItems) {
        const merged = mergeCassaDraftWithAppointmentServices({
          draftItems,
          appointmentServices: appointmentSeeds,
          agendaLinkedServiceIds: draftAgendaLinked,
        });
        agendaLinkedServiceIdsRef.current = merged.nextAgendaLinkedServiceIds;
        mergeNeedsPersist =
          merged.addedServiceNames.length > 0 ||
          merged.orphanDraftServiceNames.length > 0 ||
          // Aggiorna snapshot Agenda anche quando restano solo extra Cassa.
          (draftAgendaLinked == null &&
            merged.nextAgendaLinkedServiceIds.length > 0);
        itemsRef.current = merged.items as CashItem[];
        paymentMethodRef.current = draftPayment;
        globalDiscountEurRef.current = draftDiscEur;
        globalDiscountPctRef.current = draftDiscPct;
        setItems(merged.items as CashItem[]);
        setPaymentMethod(draftPayment);
        setGlobalDiscountEur(draftDiscEur);
        setGlobalDiscountPct(draftDiscPct);
        if (merged.addedServiceNames.length) {
          toast.message(
            `Aggiunti da Agenda: ${merged.addedServiceNames.join(", ")}`,
            {
              description: "La bozza Cassa è stata aggiornata senza perdere le tue modifiche.",
            },
          );
        }
        if (merged.orphanDraftServices.length) {
          const orphans = merged.orphanDraftServices.map((o) => ({ ...o }));
          const legacyAmbiguous =
            merged.confirmationReason === "legacy_ambiguous";
          toast.message(
            legacyAmbiguous
              ? `Da confermare (bozza precedente): ${merged.orphanDraftServiceNames.join(", ")}`
              : `Rimossi da Agenda (non in totale): ${merged.orphanDraftServiceNames.join(", ")}`,
            {
              description: legacyAmbiguous
                ? "Conservati dalla bozza ma non in totale finché non li confermi."
                : "Non vengono incassati finché non li ripristini esplicitamente.",
              action: {
                label: legacyAmbiguous ? "Conferma in cassa" : "Mantieni in cassa",
                onClick: () => {
                  setItems((prev) => {
                    const existing = new Set(
                      prev
                        .filter((p) => p.kind === "service")
                        .map((p) => p.id),
                    );
                    const toAdd = orphans.filter((o) => !existing.has(o.id));
                    const next = [...prev, ...(toAdd as CashItem[])];
                    itemsRef.current = next;
                    schedulePersistCheckoutDraft();
                    return next;
                  });
                },
              },
            },
          );
        }
        if (migratedFromLocal) {
          toast.message("Bozza locale recuperata", {
            description: "Verrà salvata sul server per questa sede.",
          });
        }
      } else if (appointmentSeeds.length) {
        const seeded = appointmentSeeds.map((seed) => ({
          kind: "service" as const,
          id: seed.service_id,
          name: seed.name,
          unitPrice: seed.unitPrice,
          listPrice: seed.listPrice,
          qty: 1,
          staffId: seed.staffId,
          ...(seed.accentHex ? { accentHex: seed.accentHex } : {}),
        }));
        agendaLinkedServiceIdsRef.current = appointmentSeeds
          .map((s) => Number(s.service_id))
          .filter((n) => Number.isFinite(n) && n > 0);
        itemsRef.current = seeded;
        paymentMethodRef.current = "cash";
        globalDiscountEurRef.current = 0;
        globalDiscountPctRef.current = null;
        setItems(seeded);
        setPaymentMethod("cash");
        setGlobalDiscountEur(0);
        setGlobalDiscountPct(null);
      } else {
        agendaLinkedServiceIdsRef.current = [];
        itemsRef.current = [];
        paymentMethodRef.current = "cash";
        globalDiscountEurRef.current = 0;
        globalDiscountPctRef.current = null;
        setItems([]);
        setPaymentMethod("cash");
        setGlobalDiscountEur(0);
        setGlobalDiscountPct(null);
      }
      cartHydratedRef.current = true;
      if (
        !alreadySold &&
        (migratedFromLocal || mergeNeedsPersist || !hadRemoteDraft)
      ) {
        // Migrazione locale, sync merge Agenda, o prima bozza da seed appuntamento.
        schedulePersistCheckoutDraft();
      }
    } else {
      // Strict Mode / reload effect: carrello già seminato per questo appuntamento.
      cartHydratedRef.current = true;
    }

    const linesReadyMs = Math.round(
      (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0,
    );
    setLoadPerfMs((p) => ({ ...p, linesReady: linesReadyMs }));
    setLoading(false);
    console.info("[cassa] lines_ready_ms", linesReadyMs, { appointmentId });

    // 2) Cataloghi + cliente + staff + status in parallelo (non bloccano le righe)
    type CashServiceRow = Awaited<ReturnType<typeof fetchCashServices>>[number];
    const [customerRes, cashRows, cashProducts, staffRows] = await Promise.all([
      a.customer_id
        ? Promise.resolve(
            supabase
              .from("customers")
              .select("first_name, last_name, phone")
              .eq("id", a.customer_id)
              .single(),
          )
            .then((r) => r.data ?? null)
            .catch(() => null)
        : Promise.resolve(null),
      Number.isFinite(salonId) && salonId > 0
        ? fetchCashServices(supabase, salonId).catch((e) => {
            console.error("fetchCashServices", e);
            return [] as CashServiceRow[];
          })
        : Promise.resolve([] as CashServiceRow[]),
      Number.isFinite(salonId) && salonId > 0
        ? fetchCashProductsForSalon(supabase, salonId).catch((e) => {
            console.error("fetchCashProductsForSalon", e);
            return [] as CashCatalogProduct[];
          })
        : Promise.resolve([] as CashCatalogProduct[]),
      Number.isFinite(salonId) && salonId > 0
        ? fetchActiveStaffListForSalon(salonId).catch((e) => {
            console.error("fetchActiveStaffListForSalon", e);
            return [] as { id: number; name: string }[];
          })
        : Promise.resolve([] as { id: number; name: string }[]),
    ]);

    if (cancelled) return;

    const priceFromCatalog = new Map<number, number>();
    for (const s of cashRows) {
      if (Number.isFinite(s.price)) priceFromCatalog.set(s.id, Number(s.price));
    }

    // Solo ID appuntamento assenti dal catalogo cassa → una query prezzi mirata
    const missingPriceIds = [
      ...new Set(
        asRows
          .map((as: any) => Number(as.service_id))
          .filter(
            (id: number) =>
              Number.isFinite(id) && id > 0 && !priceFromCatalog.has(id),
          ),
      ),
    ];
    if (missingPriceIds.length && Number.isFinite(salonId) && salonId > 0) {
      const { data: sp, error: spErr } = await supabase
        .from("service_prices")
        .select("service_id, price")
        .eq("salon_id", salonId)
        .in("service_id", missingPriceIds);
      if (spErr) console.error("Errore service_prices", spErr);
      else {
        for (const p of sp ?? []) {
          priceFromCatalog.set(Number(p.service_id), Number(p.price));
        }
      }
    }

    if (cancelled) return;

    setCustomer(customerRes);
    setServices(
      cashRows.map((s: CashServiceRow) => ({
        id: s.id,
        name: String(s.name ?? "Servizio"),
        price: s.price,
        active: true,
        accent: agendaVisualFromServiceRow(s).accent,
      })),
    );
    setProducts(cashProducts);
    setStaffOptions(
      staffRows
        .map((r) => ({
          id: Number(r.id),
          name: String(r.name ?? `Staff #${r.id}`),
        }))
        .filter((r: CashStaffOption) => Number.isFinite(r.id) && r.id > 0),
    );

    // Completa listino/prezzo 0 sulle righe già seminate
    setItems((prev) =>
      prev.map((it) => {
        if (it.kind !== "service") return it;
        const catalog = priceFromCatalog.get(it.id);
        if (catalog == null || !Number.isFinite(catalog)) return it;
        const listPrice = catalog;
        const unitPrice = it.unitPrice > 0 ? it.unitPrice : listPrice;
        return { ...it, listPrice, unitPrice };
      }),
    );

    const catalogsReadyMs = Math.round(
      (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0,
    );
    setLoadPerfMs((p) => ({ ...p, catalogsReady: catalogsReadyMs }));
    console.info("[cassa] catalogs_ready_ms", catalogsReadyMs, { appointmentId });

    if (Number.isFinite(salonId) && salonId > 0) {
      void refreshCassaStatus(salonId);
    } else {
      setCassa({
        ok: false,
        is_open: false,
        error: "salon_id appuntamento non valido",
      });
    }
  }

  load();
  return () => {
    cancelled = true;
  };
}, [appointmentId, supabase]);

  useEffect(() => {
    const pe = cassa?.session?.printer_enabled;
    if (typeof pe === "boolean") setPrinterEnabled(pe);
  }, [cassa?.session?.printer_enabled]);

  useEffect(() => {
    if (!cassa?.is_open || !printerEnabled) {
      setEpsonPeriod(null);
      return;
    }
    void refreshEpsonPeriodStatus();
  }, [cassa?.is_open, printerEnabled]);

  // Persisti bozza a ogni modifica (debounce); flush immediato su pagehide/Agenda.
  useEffect(() => {
    if (!cartHydratedRef.current || saleLockedRef.current) return;
    schedulePersistCheckoutDraft();
  }, [items, paymentMethod, globalDiscountEur, globalDiscountPct]);

  useEffect(() => {
    const flush = () => {
      if (draftPersistTimerRef.current) {
        clearTimeout(draftPersistTimerRef.current);
        draftPersistTimerRef.current = null;
      }
      // Fire-and-forget ma coalesced: l'ultima modifica esce anche se c'è già un PUT in volo.
      void persistCheckoutDraftNow({ keepalive: true });
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVis);
      flush();
    };
  }, []);

  async function setPrinterEnabledPersist(next: boolean) {
    const salonId = Number(appointment?.salon_id);
    if (!Number.isFinite(salonId) || salonId <= 0) return;
    if (!cassa?.is_open) return;
    setPrinterEnabled(next);
    try {
      const res = await fetch("/api/cassa/session-printer", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ salon_id: salonId, printer_enabled: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Errore salvataggio");
      await refreshCassaStatus(salonId);
      toast.success(
        next
          ? "Stampante fiscale attiva per questa sessione."
          : "Stampante fiscale disattivata: le vendite si salveranno senza stampa.",
      );
    } catch (e: any) {
      setPrinterEnabled(!next);
      toast.error(e?.message || "Errore");
    }
  }

  /* =======================
     HANDLERS
  ======================= */

  const productById = useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    [products],
  );

  function productQtyInCart(prev: CashItem[], productId: number): number {
    return prev
      .filter((it) => it.kind === "product" && it.id === productId)
      .reduce((s, it) => s + it.qty, 0);
  }

  function addItem(kind: "service" | "product", source: any) {
    if (kind === "product") {
      const p = source as CashCatalogProduct;
      if (!canAddCashProduct(p)) {
        toast.error(
          p.stockQty <= 0 ? "Prodotto esaurito" : "Prodotto non disponibile",
        );
        return;
      }
    }

    setItems((prev) => {
      const id = Number(source?.id);
      if (!Number.isFinite(id) || id <= 0) return prev;

      if (kind === "product") {
        const catalog = productById.get(id) ?? (source as CashCatalogProduct);
        const inCart = productQtyInCart(prev, id);
        if (inCart + 1 > catalog.stockQty) {
          toast.error("Giacenza insufficiente");
          return prev;
        }
      }

      const existingIdx = prev.findIndex(
        (it) => it.kind === kind && it.id === id,
      );
      if (existingIdx > -1 && kind === "product") {
        const next = prev.map((it, i) =>
          i === existingIdx ? { ...it, qty: it.qty + 1 } : it,
        );
        itemsRef.current = next;
        return next;
      }

      const price = toNum(source?.price, 0);
      const defaultStaff =
        kind === "service" && toNum(appointment?.staff_id, 0) > 0
          ? Number(appointment.staff_id)
          : null;

      const next = [
        ...prev,
        {
          kind,
          id,
          name: String(
            source?.name ?? (kind === "service" ? "Servizio" : "Prodotto"),
          ),
          unitPrice: price,
          listPrice: price,
          qty: 1,
          staffId: defaultStaff,
          ...(kind === "service"
            ? {
                accentHex:
                  typeof (source as any)?.accent === "string"
                    ? (source as any).accent
                    : agendaVisualFromServiceRow(source ?? {}).accent,
              }
            : {}),
        },
      ];
      itemsRef.current = next;
      return next;
    });
  }

  function updateItem(idx: number, patch: Partial<CashItem>) {
    setItems((prev) => {
      const next = prev.map((it, i) => {
        if (i !== idx) return it;
        const row: CashItem = {
          ...it,
          ...patch,
          listPrice: toNum(patch.listPrice ?? it.listPrice ?? it.unitPrice, 0),
          staffId:
            patch.staffId !== undefined
              ? patch.staffId
              : (it.staffId ?? null),
        };
        row.qty = Math.max(1, Math.trunc(toNum(row.qty, 1)));
        row.unitPrice = Math.max(0, toNum(row.unitPrice, 0));
        return row;
      });
      itemsRef.current = next;
      return next;
    });
  }

  function removeItem(idx: number) {
    setItems((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      itemsRef.current = next;
      return next;
    });
  }

  function buildSubmitItems(rows: CashItem[]): CashItem[] {
    const out: CashItem[] = [];
    const productIndex = new Map<number, number>();

    for (const row of rows) {
      if (row.kind === "product") {
        const idx = productIndex.get(row.id);
        if (idx != null) {
          const prev = out[idx];
          out[idx] = {
            ...prev,
            qty: prev.qty + row.qty,
          };
          continue;
        }
        productIndex.set(row.id, out.length);
      }
      out.push({ ...row });
    }

    return out;
  }

  function duplicateItem(idx: number): void {
    setItems((prev) => {
      const it = prev[idx];
      if (!it) return prev;
      if (it.kind === "product") {
        const catalog = productById.get(it.id);
        const inCart = productQtyInCart(prev, it.id);
        if ((catalog?.stockQty ?? 0) < inCart + 1) {
          toast.error("Giacenza insufficiente");
          return prev;
        }
        return prev.map((row, i) =>
          i === idx ? { ...row, qty: row.qty + 1 } : row,
        );
      }
      return [
        ...prev.slice(0, idx + 1),
        { ...it },
        ...prev.slice(idx + 1),
      ];
    });
  }

  /* =======================
     TOTALI (UX)
  ======================= */

  const subtotal = round2(items.reduce((s, i) => s + lineGross(i), 0));

  // % attiva → importo derivato (niente setState in effect / niente Issue React)
  const discountFromPct =
    globalDiscountPct != null
      ? round2(subtotal * (globalDiscountPct / 100))
      : null;
  const globalDisc = clamp(
    discountFromPct != null ? discountFromPct : toNum(globalDiscountEur, 0),
    0,
    subtotal,
  );
  const total = round2(Math.max(0, subtotal - globalDisc));

  function applyGlobalDiscountPct(raw: string) {
    const n = Number(String(raw).replace(",", "."));
    if (!Number.isFinite(n) || String(raw).trim() === "") {
      globalDiscountPctRef.current = null;
      setGlobalDiscountPct(null);
      persistCheckoutDraftNow();
      return;
    }
    const pct = clamp(round2(n), 0, 100);
    const eur = round2(subtotal * (pct / 100));
    // Sync immediato: click Agenda senza blur non deve perdere l’ultimo valore.
    globalDiscountPctRef.current = pct;
    globalDiscountEurRef.current = eur;
    setGlobalDiscountPct(pct);
    setGlobalDiscountEur(eur);
    persistCheckoutDraftNow();
  }

  function applyGlobalDiscountEur(raw: string) {
    const parsed = parseMoneyInput(raw);
    if (parsed == null) return;
    // Override manuale € → prevale; la % si svuota
    const eur = Math.max(0, round2(parsed));
    globalDiscountPctRef.current = null;
    globalDiscountEurRef.current = eur;
    setGlobalDiscountPct(null);
    setGlobalDiscountEur(eur);
    persistCheckoutDraftNow();
  }
  const isNotInSala =
    appointment?.status !== "in_sala" && appointment?.status !== "done";

  const linkedSaleId = Number(appointment?.sale_id);
  const hasLinkedSale =
    Number.isFinite(linkedSaleId) && linkedSaleId > 0;

  const stockValidation = useMemo(
    () => validateCartProductStock(items, products),
    [items, products],
  );

  const canClose =
    !closing &&
    !isNotInSala &&
    items.length > 0 &&
    Boolean(appointment?.id) &&
    Boolean(appointment?.salon_id) &&
    cassa?.is_open === true &&
    stockValidation.ok &&
    !(printerEnabled && epsonPeriod?.kind === "inactive");

  const closeBlockReason = useMemo(() => {
    if (stockValidation.ok) return null;
    return stockValidation.message;
  }, [stockValidation]);

  async function handleOpenCassa() {
    if (opening) return;
    const salonId = Number(appointment?.salon_id);
    if (!Number.isFinite(salonId) || salonId <= 0) return;

    setOpening(true);
    try {
      const res = await fetch("/api/cassa/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          salon_id: salonId,
          opening_cash: round2(Math.max(0, toNum(openingCash, 0))),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Errore apertura cassa");
      await refreshCassaStatus(salonId);
      toast.success("Cassa aperta");
    } catch (e: any) {
      toast.error(e?.message || "Errore apertura cassa");
    } finally {
      setOpening(false);
    }
  }

  async function handleClose() {
    if (!canClose) return;

    setClosing(true);

    const closeStartedAt =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    // unit_price + staff_id; sconto solo a livello cassa (global_discount %)
    const lines = buildSubmitItems(items).map((it) => ({
      kind: it.kind,
      id: it.id,
      qty: Math.max(1, Math.trunc(it.qty)),
      unit_price: round2(it.unitPrice),
      discount: 0,
      discount_eur: 0,
      ...(it.kind === "service" && it.staffId != null
        ? { staff_id: it.staffId }
        : {}),
    }));

    const globalDiscountPctForApi =
      subtotal > 0 ? Number(((globalDisc / subtotal) * 100).toFixed(4)) : 0;

    try {
      const res = await fetch("/api/cassa/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appointment_id: appointment.id,
          payment_method: paymentMethod,
          global_discount: globalDiscountPctForApi,
          lines,
        }),
      });

      const closeApiMs = Math.round(
        (typeof performance !== "undefined" ? performance.now() : Date.now()) -
          closeStartedAt,
      );
      console.info("[cassa] close_api_ms", closeApiMs, {
        appointmentId: appointment.id,
      });

      const data = await res.json();
      if (!res.ok) {
        if (data?.code === CASSA_STOCK_INSUFFICIENT_CODE) {
          const pid =
            data?.product_id != null && Number.isFinite(Number(data.product_id))
              ? Number(data.product_id)
              : null;
          const productName =
            pid != null
              ? items.find((it) => it.kind === "product" && it.id === pid)?.name
              : null;
          toast.error(
            formatCassaStockInsufficientMessage({
              productId: pid,
              productName,
            }),
            { duration: 10_000 }
          );
          setClosing(false);
          return;
        }
        if (data?.code === EPSON_FISCAL_PERIOD_INACTIVE_CODE) {
          setEpsonPeriod({
            kind: "inactive",
            message: EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE,
            checking: false,
          });
          toast.error(EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE, { duration: 12_000 });
          setClosing(false);
          return;
        }
        throw new Error(data?.error || "Errore durante il salvataggio");
      }

      const rawJob = data?.fiscal_print_job_id;
      const jobId =
        typeof rawJob === "number"
          ? rawJob
          : rawJob != null && !Number.isNaN(Number(rawJob))
            ? Number(rawJob)
            : undefined;
      const printerEnabledRes =
        typeof data?.printer_enabled === "boolean"
          ? data.printer_enabled
          : typeof printerEnabled === "boolean"
            ? printerEnabled
            : null;

      const closeToast = cassaCloseSuccessToast({
        warning: data?.warning != null ? String(data.warning) : null,
        fiscalPrintJobId: jobId ?? null,
        printerEnabled: printerEnabledRes,
      });
      if (closeToast.tone === "warning") {
        toast.warning(closeToast.title, {
          description: closeToast.description,
          duration: 12_000,
        });
      } else {
        toast.success(closeToast.title, {
          description: closeToast.description,
          duration: jobId != null ? 9500 : 7000,
        });
      }

      saleLockedRef.current = true;
      cartHydratedRef.current = false;
      setDraftSaveStatus("idle");
      if (draftCtxRef.current) {
        clearCassaCheckoutDraft(draftCtxRef.current);
        void deleteCassaCheckoutDraft({
          appointmentId: draftCtxRef.current.appointmentId,
          salonId: draftCtxRef.current.salonId,
          keepalive: true,
        }).catch(() => {});
      }
      draftBaseUpdatedAtRef.current = null;

      router.push("/dashboard/in-sala");
    } catch (err: any) {
      toast.error(err?.message || "Errore chiusura");
      // Bozza resta disponibile dopo errore
      void persistCheckoutDraftNow();
      setClosing(false);
    }
  }

  /* =======================
     UI
  ======================= */

  if (loading)
    return (
      <div className="p-6 text-sm text-[#f3d8b6]/90 animate-pulse" role="status">
        Caricamento cassa…
      </div>
    );

  if (error)
    return (
      <div className="p-8 text-red-400 bg-red-500/10 rounded-2xl m-6 border border-red-500/20">
 <div>{error}</div>
 <div className="mt-4 flex flex-wrap items-center gap-2">
 <Link href="/dashboard/in-sala" className={sczBtnGhost}>
 Torna in sala
 </Link>
 <button
 type="button"
 onClick={() => window.location.reload()}
 className={sczBtnPrimary}
 >
 Riprova
 </button>
 </div>
 </div>
 );

 const customerLabel = customer
 ? `${customer.first_name ?? ""} ${customer.last_name ?? ""}`.trim() ||
 "Cliente"
 : "Cliente Occasionale";

  const salonName = cassa?.salon?.name ?? null;

  const serviceRows = items
    .map((it, idx) => ({ it, idx }))
    .filter((r) => r.it.kind === "service");
  const productRows = items
    .map((it, idx) => ({ it, idx }))
    .filter((r) => r.it.kind === "product");
  const addableProductsCount = products.filter((p) => canAddCashProduct(p)).length;

  const sectionShell =
    "rounded-lg border border-[#6b4428]/55 bg-transparent overflow-hidden";
  const sectionHead =
    "flex items-end justify-between gap-3 px-3.5 pt-3 pb-2 border-b border-[#6b4428]/35";
  const rowDivider = "divide-y divide-[#6b4428]/28";
  const lineField =
    "h-8 rounded-md border border-white/10 bg-black/25 px-2 text-sm font-semibold text-white tabular-nums focus:border-white/30 outline-none";
  const addSelect =
    "w-full cursor-pointer appearance-none rounded bg-transparent py-1 text-sm font-semibold text-white/85 hover:text-white outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40 [&_option]:bg-[#1A0F0A] [&_option]:text-white";

  function renderDraftStatus(className: string) {
    if (hasLinkedSale || draftSaveStatus === "idle") return null;
    return (
      <div className={`${className} flex flex-wrap items-center gap-2`} role="status" aria-live="polite">
        <p
          className={`text-[10px] font-medium ${
            draftSaveStatus === "saving"
              ? "text-white/45"
              : draftSaveStatus === "saved"
                ? "text-emerald-300/80"
                : draftSaveStatus === "conflict"
                  ? "text-amber-200/90"
                  : "text-red-300/90"
          }`}
        >
          {draftSaveStatus === "saving"
            ? "Bozza in salvataggio…"
            : draftSaveStatus === "saved"
              ? "Bozza salvata"
              : draftSaveStatus === "conflict"
                ? "Bozza aggiornata da un’altra postazione"
                : "Conto ancora da salvare"}
        </p>
        {draftSaveStatus === "error" && (
          <button
            type="button"
            className="text-[10px] font-semibold text-[#f3d8b6] underline underline-offset-2"
            onClick={() => {
              void persistCheckoutDraftNow();
            }}
          >
            Riprova salvataggio
          </button>
        )}
      </div>
    );
  }

  function renderLineWarnings(it: CashItem) {
    const catalogProduct =
      it.kind === "product" ? productById.get(it.id) : undefined;
    const warnStock =
      catalogProduct != null &&
      productQtyInCart(items, it.id) > catalogProduct.stockQty;
    const stockStatus =
      catalogProduct != null
        ? cashProductStockStatus(catalogProduct.stockQty)
        : null;
    const warnZero = it.unitPrice === 0;
    if (!warnZero && !warnStock && !stockStatus) return null;
    return (
      <span className="flex flex-wrap items-center gap-1.5 text-[10px]">
        {stockStatus && (
          <span className="text-white/45">{cashProductStockLabel(stockStatus)}</span>
        )}
        {warnStock && <span className="text-red-300">Giacenza insufficiente</span>}
        {warnZero && <span className="text-amber-300">Prezzo 0</span>}
      </span>
    );
  }

  function renderDesktopLine(it: CashItem, idx: number) {
    const lineTotal = lineGross(it);
    return (
      <li key={`${it.kind}-${it.id}-${idx}`} className="py-3.5">
        <div className="flex items-start gap-3">
          {it.kind === "service" ? (
            <span
              className="mt-2 h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: it.accentHex ?? "rgba(255,255,255,0.3)" }}
              aria-hidden
            />
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-3">
              <p className="truncate text-[15px] font-medium text-white/90">
                {it.name}
              </p>
              <p className="shrink-0 text-[15px] font-semibold tabular-nums text-white">
                € {lineTotal.toFixed(2)}
              </p>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {it.kind === "service" ? (
                <select
                  aria-label={`Collaboratore per ${it.name}`}
                  value={it.staffId ?? ""}
                  onChange={(e) => {
                    const v = e.target.value;
                    updateItem(idx, {
                      staffId: v === "" ? null : Number(v),
                    });
                  }}
                  className={`${lineField} max-w-[11rem] font-medium`}
                >
                  <option value="">Collaboratore —</option>
                  {staffOptions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <label className="flex items-center gap-1 text-xs text-white/40">
                Qtà
                <input
                  type="number"
                  min={1}
                  value={it.qty}
                  onChange={(e) =>
                    updateItem(idx, {
                      qty: Math.max(1, Number(e.target.value) || 1),
                    })
                  }
                  className={`${lineField} w-14 text-center`}
                />
              </label>
              <label className="flex items-center gap-1 text-xs text-white/40">
                €
                <input
                  type="text"
                  inputMode="decimal"
                  value={String(it.unitPrice)}
                  onChange={(e) => {
                    const parsed = parseMoneyInput(e.target.value);
                    if (parsed == null) return;
                    updateItem(idx, {
                      unitPrice: Math.max(0, round2(parsed)),
                    });
                  }}
                  className={`${lineField} w-20 text-center`}
                />
              </label>
              {it.listPrice > 0 &&
                Math.abs(it.listPrice - it.unitPrice) > 0.001 && (
                  <span className="text-[10px] text-white/35">
                    list. {it.listPrice.toFixed(2)}
                  </span>
                )}
              {renderLineWarnings(it)}
              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => duplicateItem(idx)}
                  className="w-8 h-8 flex items-center justify-center rounded-md text-white/45 hover:bg-white/[0.06] hover:text-white transition"
                  title="Duplica riga"
                  aria-label={`Duplica ${it.name}`}
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
                </button>
                <button
                  type="button"
                  onClick={() => removeItem(idx)}
                  className="w-8 h-8 flex items-center justify-center rounded-md text-red-300/70 hover:bg-red-500/15 hover:text-red-300 transition"
                  title="Elimina"
                  aria-label={`Elimina ${it.name}`}
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </li>
    );
  }

  return (
    <div className="min-h-screen px-3 py-4 md:px-5 md:py-5 pb-28 sm:pb-10 text-white max-w-6xl mx-auto space-y-3 animate-in fade-in duration-500">
      {isNotInSala && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-3 space-y-2">
          <p className="text-sm font-semibold text-red-200">Appuntamento non in sala</p>
          <p className="text-sm text-red-200/80">
            Porta il cliente in sala, poi torna qui per chiudere lo scontrino.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link
              href="/dashboard/in-sala"
              className="h-9 px-3 rounded-lg text-sm font-semibold bg-[#f3d8b6] text-black inline-flex items-center"
            >
              In sala
            </Link>
            <Link
              href="/dashboard/agenda"
              className="h-9 px-3 rounded-lg text-sm border border-white/10 text-white/80 inline-flex items-center"
            >
              Agenda
            </Link>
          </div>
        </div>
      )}

      {/* Contesto + totale (titolo già nel chrome Header). */}
      <div className="lg:hidden flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1">
          <Link
            href="/dashboard/in-sala"
            className="text-xs text-white/45 hover:text-[#f3d8b6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6]/50 rounded"
          >
            ← In sala
          </Link>
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <p className="text-lg font-semibold text-[#f3d8b6] truncate">
              {customerLabel}
            </p>
            {appointment?.customer_id ? (
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                aria-expanded={historyOpen}
                className="shrink-0 h-8 px-2.5 rounded-lg border border-white/15 bg-white/[0.04] text-xs font-semibold text-[#f3d8b6] hover:bg-white/[0.08] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6]/50"
              >
                Storico cliente
              </button>
            ) : null}
          </div>
          <p className="text-sm text-white/50 truncate">
            {salonName ?? `Salone #${appointment?.salon_id}`}
          </p>
          {loadPerfMs.linesReady != null && (
            <p className="text-[10px] text-white/30 tabular-nums">
              Righe {loadPerfMs.linesReady}ms
              {loadPerfMs.catalogsReady != null
                ? ` · cataloghi ${loadPerfMs.catalogsReady}ms`
                : ""}
            </p>
          )}
        </div>
        <div className="shrink-0 text-left sm:text-right rounded-xl border border-[#f3d8b6]/30 bg-[#f3d8b6]/10 px-4 py-3">
          <div className="text-xs text-[#f3d8b6]/80">Totale</div>
          <div className="text-2xl font-semibold tabular-nums text-[#f3d8b6]">
            € {total.toFixed(2)}
          </div>
        </div>
      </div>

      <div className="hidden lg:flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <Link
            href="/dashboard/in-sala"
            className="text-xs text-white/40 hover:text-[#f3d8b6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6]/50 rounded"
          >
            ← In sala
          </Link>
          <div className="flex flex-wrap items-center gap-3 min-w-0">
            <h1 className="truncate text-xl font-semibold tracking-tight text-white">
              {customerLabel}
            </h1>
            {appointment?.customer_id ? (
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                aria-expanded={historyOpen}
                className="shrink-0 h-8 px-2.5 rounded-lg border border-white/15 bg-white/[0.04] text-xs font-semibold text-white/80 hover:bg-white/[0.08] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40"
              >
                Storico cliente
              </button>
            ) : null}
          </div>
          <p className="text-sm text-white/45 truncate">
            {salonName ?? `Salone #${appointment?.salon_id}`}
            {cassaLoading
              ? " · verifica cassa…"
              : cassa?.is_open
                ? " · cassa aperta"
                : " · cassa chiusa"}
          </p>
          {loadPerfMs.linesReady != null && (
            <p className="text-[10px] text-white/30 tabular-nums">
              Righe {loadPerfMs.linesReady}ms
              {loadPerfMs.catalogsReady != null
                ? ` · cataloghi ${loadPerfMs.catalogsReady}ms`
                : ""}
            </p>
          )}
        </div>
        <p className="text-sm tabular-nums text-white/40">
          {items.length} {items.length === 1 ? "voce" : "voci"} · subtotale €{" "}
          {subtotal.toFixed(2)}
        </p>
      </div>

      {historyOpen && appointment?.customer_id ? (
        <ClientTimelinePanel
          customerId={String(appointment.customer_id)}
          open={true}
          onOpenChange={(next) => {
            if (!next) setHistoryOpen(false);
          }}
          eyebrow="Storico cliente"
          title="Visite e servizi"
          className="rounded-xl border border-white/10 bg-scz-dark p-4 md:p-5 space-y-3"
          completedVisitsOnly
          excludeAppointmentId={
            Number.isFinite(appointmentId) ? appointmentId : null
          }
        />
      ) : null}

      {printerEnabled && epsonPeriod?.kind === "inactive" ? (
        <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 px-3 py-3 md:px-4 space-y-2">
          <p className="text-sm font-semibold text-amber-100">
            {EPSON_FISCAL_PERIOD_INACTIVE_MESSAGE}
          </p>
          <p className="text-xs text-amber-100/75">
            Esegui la chiusura fiscale sull’Epson (anche da Boss). Il conto resta
            salvato in bozza: nessuna Z automatica dal gestionale.
          </p>
          <button
            type="button"
            disabled={epsonPeriod.checking}
            onClick={() => void refreshEpsonPeriodStatus({ toastOnActive: true })}
            className="h-9 px-3 rounded-lg border border-amber-300/40 text-sm font-medium text-amber-50 hover:bg-amber-400/10 disabled:opacity-50"
          >
            {epsonPeriod.checking ? "Verifica…" : "Ricontrolla stampante"}
          </button>
        </div>
      ) : null}
      {printerEnabled && epsonPeriod?.kind === "unverifiable" ? (
        <div className="rounded-xl border border-white/15 bg-white/[0.04] px-3 py-2.5 md:px-4 flex flex-wrap items-center gap-3">
          <p className="text-sm text-white/65">{EPSON_STATUS_UNVERIFIABLE_MESSAGE}</p>
          <button
            type="button"
            disabled={epsonPeriod.checking}
            onClick={() => void refreshEpsonPeriodStatus()}
            className="h-8 px-3 rounded-lg border border-white/15 text-xs text-white/70 hover:bg-white/[0.06] disabled:opacity-50 sm:ml-auto"
          >
            {epsonPeriod.checking ? "Verifica…" : "Ricontrolla stampante"}
          </button>
        </div>
      ) : null}

      {/* Stato cassa + stampante */}
      <div className="rounded-xl border border-white/[0.08] bg-scz-dark px-3 py-3 md:px-4 space-y-2.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="text-sm font-medium text-white/55">Stato cassa</span>
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium ${
              cassaLoading
                ? "bg-white/10 text-white/50"
                : cassa?.is_open
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "bg-red-500/20 text-red-300"
            }`}
          >
            {cassaLoading ? "Verifica…" : cassa?.is_open ? "Aperta" : "Chiusa"}
          </span>
          {cassa?.error ? (
            <span className="text-sm text-red-400/90">{cassa.error}</span>
          ) : (
            <span className="text-sm text-white/45">
              {cassa?.is_open ? (
                <>
                  <span className="lg:hidden">Puoi chiudere lo scontrino in fondo</span>
                  <span className="hidden lg:inline">
                    Puoi chiudere lo scontrino dal pannello a destra
                  </span>
                </>
              ) : (
                "Apri la cassa per abilitare la chiusura"
              )}
            </span>
          )}
          {cassa?.is_open ? (
            <button
              type="button"
              onClick={async () => {
                await refreshCassaStatus(Number(appointment?.salon_id));
                toast.message("Stato cassa aggiornato");
              }}
              className="h-9 px-3 rounded-lg border border-white/10 text-sm text-white/70 hover:bg-white/[0.06] sm:ml-auto"
            >
              Aggiorna
            </button>
          ) : null}
        </div>

        {cassa?.is_open ? (
          <div className="flex flex-wrap items-center gap-3 pt-1 border-t border-white/[0.06]">
            <span className="text-sm text-white/55">Stampante in chiusura</span>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium ${
                printerEnabled
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "bg-amber-500/15 text-amber-200"
              }`}
            >
              {printerEnabled ? "Attiva" : "Spenta"}
            </span>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-white/85">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-white/20 bg-black/40"
                checked={printerEnabled}
                onChange={(e) => void setPrinterEnabledPersist(e.target.checked)}
              />
              Stampa allo scontrino
            </label>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/[0.06]">
            <label className="text-xs text-white/45" htmlFor="cassa-opening-cash">
              Fondo cassa (€)
            </label>
            <input
              id="cassa-opening-cash"
              type="number"
              min={0}
              step={5}
              value={openingCash}
              onChange={(e) => setOpeningCash(Math.max(0, Number(e.target.value) || 0))}
              className="w-24 bg-black/40 border border-white/10 rounded-lg py-2 px-3 text-sm font-semibold text-white focus:border-[#f3d8b6]/50 outline-none"
            />
            <button
              type="button"
              onClick={handleOpenCassa}
              disabled={opening}
              className={`h-9 px-3 rounded-lg text-sm font-semibold ${
                opening
                  ? "bg-white/5 text-white/30 cursor-not-allowed border border-white/10"
                  : "bg-[#f3d8b6] text-black hover:opacity-95"
              }`}
            >
              {opening ? "Apertura…" : "Apri cassa"}
            </button>
          </div>
        )}
      </div>

      {hasLinkedSale && <FiscalDocumentCard saleId={linkedSaleId} />}

      {/* Layout mobile / tablet (stacked) */}
      <div className="lg:hidden space-y-3">
      {/* AGGIUNGI SERVIZI / PRODOTTI */}
      <div className="overflow-hidden rounded-2xl border border-white/10 bg-scz-dark">
        <div className="border-b border-white/10 bg-black/20 px-6 py-4">
          <div className="text-xs font-medium text-white/40">
            Aggiungi alla vendita
          </div>
          <div className="mt-1 text-sm text-white/50">
            Servizi e prodotti da listino
          </div>
        </div>
        <div className="p-6 md:p-7 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-medium text-white/40 block mb-2">
              Servizi
            </label>
            <select
              className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-3 text-white/90 focus:border-[#f3d8b6]/50 focus:ring-1 focus:ring-[#f3d8b6]/20 outline-none appearance-none cursor-pointer text-sm"
 onChange={(e) => {
 const s = services.find((x) => x.id === Number(e.target.value));
 if (s) addItem("service", s);
 e.target.value = "";
 }}
 >
 <option value="">+ Aggiungi servizio...</option>
              {services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} — €{s.price}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs font-medium text-white/40 block mb-2">
              Prodotti
            </label>
            <select
              className="w-full bg-black/30 border border-white/10 rounded-xl px-4 py-3 text-white/90 focus:border-[#f3d8b6]/50 focus:ring-1 focus:ring-[#f3d8b6]/20 outline-none appearance-none cursor-pointer text-sm"
 onChange={(e) => {
 const p = products.find((x) => x.id === Number(e.target.value));
 if (p) addItem("product", p);
 e.target.value = "";
 }}
 >
 <option value="">+ Aggiungi prodotto...</option>
              {products.map((p) => {
                const status = cashProductStockStatus(p.stockQty);
                const addable = canAddCashProduct(p);
                const qtyLabel =
                  p.stockQty % 1 === 0
                    ? String(Math.trunc(p.stockQty))
                    : p.stockQty.toFixed(1);
                return (
                  <option key={p.id} value={p.id} disabled={!addable}>
                    {p.name} — €{p.price.toFixed(2)} · {cashProductStockLabel(status)} (
                    {qtyLabel} pz)
                  </option>
                );
              })}
            </select>
            <p className="mt-1.5 text-[10px] text-white/45">
              {products.filter((p) => canAddCashProduct(p)).length} prodotti con giacenza
              in salone
            </p>
          </div>
        </div>
      </div>

      {/* ITEMS LIST — Cart enterprise */}
      <div className="overflow-hidden rounded-2xl border border-white/10 bg-scz-dark">
        <div className="border-b border-white/10 bg-black/20 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="text-xs font-medium text-white/40">
              Righe in scontrino
            </div>
            <div className="mt-1 text-sm text-white/50">
              Servizi e prodotti in scontrino
            </div>
            {renderDraftStatus("mt-1")}
          </div>
          <div className="flex items-center gap-4 text-sm">
            <span className="rounded-full bg-[#f3d8b6]/10 border border-[#f3d8b6]/20 px-3 py-1.5 font-bold text-[#f3d8b6]">
 {items.length} {items.length === 1 ? "voce" : "voci"}
            </span>
            <span className="text-white/50">
              Subtotale <span className="font-extrabold text-white/90">€ {subtotal.toFixed(2)}</span>
            </span>
            <span className="text-white/40">
 {items.filter((i) => i.kind === "product").length} prodotti
            </span>
          </div>
        </div>

        <div className="max-h-[420px] md:max-h-[480px] overflow-y-auto">
          <table className="w-full table-fixed text-sm">
            <colgroup>
              <col className="w-[18%]" />
              <col className="w-[26%]" />
              <col className="w-[10%]" />
              <col className="w-[16%]" />
              <col className="w-[14%]" />
              <col className="w-[16%]" />
            </colgroup>
            <thead>
              <tr className="bg-black/30">
                <th className="px-2 py-2.5 text-[11px] font-medium border-b border-white/10 text-left text-white/90">Nome</th>
                <th className="px-2 py-2.5 text-[11px] font-medium border-b border-white/10 text-left text-white/90">Collaboratore</th>
                <th className="px-2 py-2.5 text-[11px] font-medium border-b border-white/10 text-right text-white/90">Qtà</th>
                <th className="px-2 py-2.5 text-[11px] font-medium border-b border-white/10 text-right text-white/90">Prezzo</th>
                <th className="px-2 py-2.5 text-[11px] font-medium border-b border-white/10 text-right text-[#f3d8b6]">Totale</th>
                <th className="px-2 py-2.5 text-[11px] font-medium border-b border-white/10 text-right text-white/50">Azioni</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-16 text-center">
                    <div className="text-white/40 text-sm font-medium">Nessuna riga nel conto</div>
 </td>
 </tr>
 ) : (
 items.map((it, idx) => {
 const lineTotal = lineGross(it);
 const warnZero = it.unitPrice === 0;
 const warnQty = it.qty > 99;
 const catalogProduct =
 it.kind === "product" ? productById.get(it.id) : undefined;
 const lineStock =
 catalogProduct != null
 ? productQtyInCart(items, it.id)
 : 0;
 const warnStock =
 it.kind === "product" &&
 catalogProduct != null &&
 lineStock > catalogProduct.stockQty;
 const stockStatus =
 catalogProduct != null
 ? cashProductStockStatus(catalogProduct.stockQty)
 : null;
 const svcTint =
 it.kind === "service" && it.accentHex
                      ? `${it.accentHex}22`
                      : undefined;
                  return (
                    <tr
                      key={`${it.kind}-${it.id}-${idx}`}
                      className={`border-b border-white/5 transition-colors hover:bg-white/[0.06] group ${
                        idx % 2 === 0 ? "bg-black/5" : "bg-black/10"
                      }`}
                      style={
                        it.kind === "service" && it.accentHex
                          ? {
                              boxShadow: `inset 3px 0 0 0 ${it.accentHex}`,
                              background: `linear-gradient(90deg, ${svcTint} 0%, transparent 48%), ${
                                idx % 2 === 0 ? "rgba(0,0,0,0.12)" : "rgba(0,0,0,0.18)"
                              }`,
                            }
                          : undefined
                      }
                    >
                      <td className="px-2 py-2 align-middle">
                        <div className="flex items-start gap-1.5 min-w-0">
                          <span
                            className={`mt-0.5 shrink-0 text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                              it.kind === "service"
                                ? "bg-blue-500/20 text-blue-300"
                                : "bg-emerald-500/20 text-emerald-300"
                            }`}
                          >
                            {it.kind === "service" ? "S" : "P"}
                          </span>
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-[#f3d8b6] text-[13px]">
                              {it.name}
                            </div>
                            {(warnZero || warnQty || warnStock || stockStatus) && (
                              <div className="flex flex-wrap gap-1 mt-0.5">
                                {it.kind === "product" && stockStatus && (
                                  <span className="text-[9px] text-white/50">
                                    {cashProductStockLabel(stockStatus)}
                                  </span>
                                )}
                                {warnStock && (
                                  <span className="text-[9px] text-red-300">Giacenza</span>
                                )}
                                {warnZero && (
                                  <span className="text-[9px] text-amber-300">Prezzo 0</span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-2 py-2 text-left align-middle">
                        {it.kind === "service" ? (
                          <select
                            value={it.staffId ?? ""}
                            onChange={(e) => {
                              const v = e.target.value;
                              updateItem(idx, {
                                staffId: v === "" ? null : Number(v),
                              });
                            }}
                            className="w-full bg-black/40 border border-white/10 rounded-lg py-1.5 px-1.5 text-[11px] font-medium text-white focus:border-[#f3d8b6]/50 outline-none"
                          >
                            <option value="">—</option>
                            {staffOptions.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="text-white/30 text-xs">—</span>
                        )}
                      </td>
                      <td className="px-1 py-2 text-right align-middle">
                        <input
                          type="number"
                          min={1}
                          value={it.qty}
                          onChange={(e) =>
                            updateItem(idx, {
                              qty: Math.max(1, Number(e.target.value) || 1),
                            })
                          }
                          className="w-11 bg-black/40 border border-white/10 rounded-lg py-1.5 text-center text-sm font-bold text-white focus:border-[#f3d8b6]/50 outline-none"
                        />
                      </td>
                      <td className="px-1 py-2 text-right align-middle">
                        <input
                          type="text"
                          inputMode="decimal"
                          value={String(it.unitPrice)}
                          onChange={(e) => {
                            const parsed = parseMoneyInput(e.target.value);
                            if (parsed == null) return;
                            updateItem(idx, {
                              unitPrice: Math.max(0, round2(parsed)),
                            });
                          }}
                          className="w-full max-w-[4.75rem] ml-auto block bg-black/40 border border-white/10 rounded-lg py-1.5 text-center text-sm font-bold text-white focus:border-[#f3d8b6]/50 outline-none"
                        />
                        {it.listPrice > 0 &&
                          Math.abs(it.listPrice - it.unitPrice) > 0.001 && (
                            <div className="mt-0.5 text-[9px] text-white/35">
                              list. {it.listPrice.toFixed(2)}
                            </div>
                          )}
                      </td>
                      <td className="px-2 py-2 text-right font-extrabold text-[#f3d8b6] align-middle tabular-nums text-[13px]">
                        {lineTotal.toFixed(2)}
                      </td>
                      <td className="px-1 py-2 text-right align-middle">
                        <div className="flex items-center justify-end gap-0.5">
                          <button
                            onClick={() => duplicateItem(idx)}
                            className="w-8 h-8 flex items-center justify-center rounded-lg border border-white/10 text-white/60 hover:bg-white/10 hover:text-[#f3d8b6] transition-all"
                            title="Duplica riga"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
                          </button>
                          <button
                            onClick={() => removeItem(idx)}
                            className="w-8 h-8 flex items-center justify-center rounded-lg border border-red-500/20 text-red-400/80 hover:bg-red-500/20 hover:text-red-300 transition-all"
                            title="Elimina"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Riepilogo → pagamento → conferma */}
      <div
        id="cassa-riepilogo"
        className="overflow-hidden rounded-xl border border-[#f3d8b6]/25 bg-scz-dark"
      >
        <div className="border-b border-white/[0.06] px-3 py-2.5 md:px-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#f3d8b6]">Riepilogo e pagamento</h2>
          <p className="text-xs text-white/45">
            {items.length} {items.length === 1 ? "riga" : "righe"} ·{" "}
            {paymentMethod === "cash" ? "Contanti" : "Carta / POS"}
          </p>
        </div>

        <div className="p-3 md:p-4 space-y-4">
          <div className="rounded-lg border border-[#f3d8b6]/40 bg-[#f3d8b6]/10 px-4 py-3.5 flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-[#f3d8b6]/85">
                Totale da pagare
              </div>
              <div className="mt-0.5 text-3xl font-semibold tabular-nums text-[#f3d8b6]">
                € {total.toFixed(2)}
              </div>
            </div>
            <div className="text-sm text-white/55 tabular-nums">
              Subtotale € {subtotal.toFixed(2)}
              {globalDisc > 0 ? ` · sconto € ${globalDisc.toFixed(2)}` : null}
            </div>
          </div>
          <div className="max-w-md">
            <div className="text-xs text-white/50 mb-1">Sconto cassa</div>
            <div className="flex flex-wrap items-end gap-3">
              <div className="w-28">
                <label
                  htmlFor="cassa-sconto-pct"
                  className="text-[10px] text-white/40 block"
                >
                  %
                </label>
                <input
                  id="cassa-sconto-pct"
                  type="text"
                  inputMode="decimal"
                  value={globalDiscountPct == null ? "" : String(globalDiscountPct)}
                  onChange={(e) => {
                    if (e.target.value.trim() === "") {
                      setGlobalDiscountPct(null);
                      return;
                    }
                    applyGlobalDiscountPct(e.target.value);
                  }}
                  className={`${sczField} mt-1 font-semibold tabular-nums`}
                  placeholder="—"
                />
              </div>
              <div className="w-36">
                <label
                  htmlFor="cassa-sconto"
                  className="text-[10px] text-white/40 block"
                >
                  €
                </label>
                <input
                  id="cassa-sconto"
                  type="text"
                  inputMode="decimal"
                  value={String(globalDisc)}
                  onChange={(e) => {
                    if (e.target.value.trim() === "") {
                      globalDiscountPctRef.current = null;
                      globalDiscountEurRef.current = 0;
                      setGlobalDiscountPct(null);
                      setGlobalDiscountEur(0);
                      persistCheckoutDraftNow();
                      return;
                    }
                    applyGlobalDiscountEur(e.target.value);
                  }}
                  className={`${sczField} mt-1 font-semibold tabular-nums`}
                  placeholder="0,00"
                />
              </div>
            </div>
            {globalDiscountEur > subtotal ? (
              <p className="mt-1 text-xs text-amber-300/90">
                Limitato a € {globalDisc.toFixed(2)}
              </p>
            ) : null}
          </div>

          <div>
            <div className="text-xs font-medium text-white/50 mb-2">
              Metodo di pagamento
            </div>
            <div
              className="grid grid-cols-2 gap-2"
              role="group"
              aria-label="Metodo di pagamento"
            >
              <button
                type="button"
                onClick={() => setPaymentMethod("cash")}
                aria-pressed={paymentMethod === "cash"}
                className={`min-h-12 rounded-lg px-3 py-3 text-sm font-semibold border transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6] ${
                  paymentMethod === "cash"
                    ? "bg-[#f3d8b6] text-[#1c0f0a] border-[#f3d8b6]"
                    : "bg-black/25 border-white/10 text-white/70 hover:bg-white/[0.06]"
                }`}
              >
                Contanti
              </button>
              <button
                type="button"
                onClick={() => setPaymentMethod("card")}
                aria-pressed={paymentMethod === "card"}
                className={`min-h-12 rounded-lg px-3 py-3 text-sm font-semibold border transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6] ${
                  paymentMethod === "card"
                    ? "bg-[#f3d8b6] text-[#1c0f0a] border-[#f3d8b6]"
                    : "bg-black/25 border-white/10 text-white/70 hover:bg-white/[0.06]"
                }`}
              >
                Carta / POS
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-white/[0.08] bg-black/20 px-3 py-2">
            <span className="text-xs text-white/50">Stampante</span>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium ${
                printerEnabled
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "bg-amber-500/15 text-amber-200"
              }`}
            >
              {printerEnabled ? "Attiva" : "Spenta"}
            </span>
            {cassa?.is_open ? (
              <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm text-white/85">
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-white/20 bg-black/40"
                  checked={printerEnabled}
                  onChange={(e) => void setPrinterEnabledPersist(e.target.checked)}
                />
                Stampa allo scontrino
              </label>
            ) : (
              <span className="ml-auto text-xs text-white/45">
                Si conferma all’apertura cassa
              </span>
            )}
          </div>

          <div className="space-y-2 pt-1">
            <button
              type="button"
              disabled={!canClose}
              onClick={handleClose}
              className={`w-full min-h-14 rounded-lg text-base font-semibold transition flex items-center justify-center gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6] ${
                !canClose
                  ? "bg-black/20 text-white/35 cursor-not-allowed border border-white/10"
                  : sczBtnPrimary.replace("px-3.5 py-2", "px-4 py-3.5 w-full")
              }`}
              title={
                closeBlockReason ??
                (cassa?.is_open
                  ? items.length
                    ? ""
                    : "Aggiungi almeno una riga"
                  : "Apri la cassa prima di procedere")
              }
            >
              {closing ? (
                <>
                  <svg
                    className="animate-spin h-5 w-5"
                    viewBox="0 0 24 24"
                    aria-hidden
                  >
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                      fill="none"
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                    />
                  </svg>
                  Registrazione…
                </>
              ) : cassa?.is_open ? (
                printerEnabled ? (
                  <>Conferma · € {total.toFixed(2)} · stampa</>
                ) : (
                  <>Conferma · € {total.toFixed(2)}</>
                )
              ) : (
                "Apri cassa per confermare"
              )}
            </button>
            {!canClose ? (
              <p className="text-sm text-amber-200/90" role="status">
                {closeBlockReason ??
                  (!cassa?.is_open
                    ? "Apri la cassa dalla barra sopra, poi conferma qui."
                    : items.length === 0
                      ? "Aggiungi almeno una riga al riepilogo."
                      : null)}
              </p>
            ) : (
              <p className="text-sm text-white/50">
                {paymentMethod === "cash" ? "Contanti" : "Carta / POS"} · totale €{" "}
                {total.toFixed(2)}
                {printerEnabled ? " · con stampa" : " · senza stampa"}
              </p>
            )}
          </div>
        </div>
      </div>
      </div>

      {/* Layout desktop: righe a sinistra, pannello pagamento sticky a destra */}
      <div className="hidden lg:block">
        <div className="grid grid-cols-[minmax(0,1fr)_340px] items-start gap-8">
          <div className="min-w-0 space-y-5">
            <section className={sectionShell} aria-label="Servizi">
              <div className={sectionHead}>
                <h2 className="text-sm font-medium text-white/55">Servizi</h2>
                <span className="text-xs text-white/35">
                  {serviceRows.length} {serviceRows.length === 1 ? "riga" : "righe"}
                </span>
              </div>
              {serviceRows.length === 0 ? (
                <p className="px-3.5 py-5 text-sm text-white/35">
                  Nessun servizio nel conto
                </p>
              ) : (
                <ul className={`${rowDivider} px-3.5`}>
                  {serviceRows.map(({ it, idx }) => renderDesktopLine(it, idx))}
                </ul>
              )}
              <div className="border-t border-[#6b4428]/35 px-3.5 py-2.5">
                <select
                  aria-label="Aggiungi servizio"
                  className={addSelect}
                  onChange={(e) => {
                    const s = services.find((x) => x.id === Number(e.target.value));
                    if (s) addItem("service", s);
                    e.target.value = "";
                  }}
                >
                  <option value="">+ Aggiungi servizio</option>
                  {services.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} — €{s.price}
                    </option>
                  ))}
                </select>
              </div>
            </section>

            <section className={sectionShell} aria-label="Prodotti">
              <div className={sectionHead}>
                <h2 className="text-sm font-medium text-white/55">Prodotti</h2>
                <span className="text-xs text-white/35">
                  {productRows.length} {productRows.length === 1 ? "riga" : "righe"}
                </span>
              </div>
              {productRows.length === 0 ? (
                <p className="px-3.5 py-5 text-sm text-white/35">
                  Nessun prodotto nel conto
                </p>
              ) : (
                <ul className={`${rowDivider} px-3.5`}>
                  {productRows.map(({ it, idx }) => renderDesktopLine(it, idx))}
                </ul>
              )}
              <div className="border-t border-[#6b4428]/35 px-3.5 py-2.5 flex items-center gap-3">
                <select
                  aria-label="Aggiungi prodotto"
                  className={`${addSelect} min-w-0 flex-1`}
                  onChange={(e) => {
                    const p = products.find((x) => x.id === Number(e.target.value));
                    if (p) addItem("product", p);
                    e.target.value = "";
                  }}
                >
                  <option value="">+ Aggiungi prodotto</option>
                  {products.map((p) => {
                    const status = cashProductStockStatus(p.stockQty);
                    const addable = canAddCashProduct(p);
                    const qtyLabel =
                      p.stockQty % 1 === 0
                        ? String(Math.trunc(p.stockQty))
                        : p.stockQty.toFixed(1);
                    return (
                      <option key={p.id} value={p.id} disabled={!addable}>
                        {p.name} — €{p.price.toFixed(2)} · {cashProductStockLabel(status)} (
                        {qtyLabel} pz)
                      </option>
                    );
                  })}
                </select>
                <span className="shrink-0 text-[10px] text-white/40">
                  {addableProductsCount} con giacenza in salone
                </span>
              </div>
            </section>
          </div>

          <aside className="sticky top-20" aria-label="Riepilogo e pagamento">
            <div className="space-y-5 rounded-xl border border-white/[0.08] bg-scz-dark p-5">
              <div>
                <p className="text-xs font-medium text-white/45">Totale</p>
                <p className="mt-1 text-4xl font-semibold tracking-tight tabular-nums text-white">
                  € {total.toFixed(2)}
                </p>
                <p className="mt-1.5 text-sm tabular-nums text-white/40">
                  Subtotale € {subtotal.toFixed(2)}
                  {globalDisc > 0 ? ` · sconto € ${globalDisc.toFixed(2)}` : ""}
                </p>
              </div>

              <div>
                <div className="mb-1.5 text-xs text-white/50">Sconto cassa</div>
                <div className="flex gap-2">
                  <div className="w-[4.5rem]">
                    <label
                      htmlFor="cassa-sconto-pct-desktop"
                      className="block text-[10px] text-white/35"
                    >
                      %
                    </label>
                    <input
                      id="cassa-sconto-pct-desktop"
                      type="text"
                      inputMode="decimal"
                      value={globalDiscountPct == null ? "" : String(globalDiscountPct)}
                      onChange={(e) => {
                        if (e.target.value.trim() === "") {
                          setGlobalDiscountPct(null);
                          return;
                        }
                        applyGlobalDiscountPct(e.target.value);
                      }}
                      className={`${sczField} mt-1 font-semibold tabular-nums`}
                      placeholder="—"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <label
                      htmlFor="cassa-sconto-desktop"
                      className="block text-[10px] text-white/35"
                    >
                      €
                    </label>
                    <input
                      id="cassa-sconto-desktop"
                      type="text"
                      inputMode="decimal"
                      value={String(globalDisc)}
                      onChange={(e) => {
                        if (e.target.value.trim() === "") {
                          globalDiscountPctRef.current = null;
                          globalDiscountEurRef.current = 0;
                          setGlobalDiscountPct(null);
                          setGlobalDiscountEur(0);
                          persistCheckoutDraftNow();
                          return;
                        }
                        applyGlobalDiscountEur(e.target.value);
                      }}
                      className={`${sczField} mt-1 font-semibold tabular-nums`}
                      placeholder="0,00"
                    />
                  </div>
                </div>
                {globalDiscountEur > subtotal ? (
                  <p className="mt-1 text-xs text-amber-300/90">
                    Limitato a € {globalDisc.toFixed(2)}
                  </p>
                ) : null}
              </div>

              <div>
                <div className="mb-2 text-xs text-white/50">Metodo di pagamento</div>
                <div
                  className="grid grid-cols-2 gap-2"
                  role="group"
                  aria-label="Metodo di pagamento"
                >
                  <button
                    type="button"
                    onClick={() => setPaymentMethod("cash")}
                    aria-pressed={paymentMethod === "cash"}
                    className={`min-h-11 rounded-lg border px-3 py-2.5 text-sm font-medium transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40 ${
                      paymentMethod === "cash"
                        ? "border-white/35 bg-white/[0.08] text-white"
                        : "border-white/10 bg-transparent text-white/55 hover:bg-white/[0.04]"
                    }`}
                  >
                    Contanti
                  </button>
                  <button
                    type="button"
                    onClick={() => setPaymentMethod("card")}
                    aria-pressed={paymentMethod === "card"}
                    className={`min-h-11 rounded-lg border px-3 py-2.5 text-sm font-medium transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/40 ${
                      paymentMethod === "card"
                        ? "border-white/35 bg-white/[0.08] text-white"
                        : "border-white/10 bg-transparent text-white/55 hover:bg-white/[0.04]"
                    }`}
                  >
                    Carta / POS
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 text-xs">
                <span className="text-white/45">Stampante</span>
                <span
                  className={`inline-flex items-center px-1.5 py-0.5 rounded font-medium ${
                    printerEnabled
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-amber-500/15 text-amber-200"
                  }`}
                >
                  {printerEnabled ? "Attiva" : "Spenta"}
                </span>
                {cassa?.is_open ? (
                  <label className="ml-auto flex cursor-pointer items-center gap-2 text-white/70">
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded border-white/20 bg-black/40"
                      checked={printerEnabled}
                      onChange={(e) => void setPrinterEnabledPersist(e.target.checked)}
                    />
                    Stampa
                  </label>
                ) : (
                  <span className="ml-auto text-white/40">
                    Si conferma all’apertura cassa
                  </span>
                )}
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={!canClose}
                  onClick={handleClose}
                  className={`w-full min-h-14 rounded-lg text-base font-semibold transition flex items-center justify-center gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f3d8b6] ${
                    !canClose
                      ? "bg-black/20 text-white/35 cursor-not-allowed border border-white/10"
                      : sczBtnPrimary.replace("px-3.5 py-2", "px-4 py-3.5 w-full")
                  }`}
                  title={
                    closeBlockReason ??
                    (cassa?.is_open
                      ? items.length
                        ? ""
                        : "Aggiungi almeno una riga"
                      : "Apri la cassa prima di procedere")
                  }
                >
                  {closing ? (
                    <>
                      <svg className="animate-spin h-5 w-5" viewBox="0 0 24 24" aria-hidden>
                        <circle
                          className="opacity-25"
                          cx="12"
                          cy="12"
                          r="10"
                          stroke="currentColor"
                          strokeWidth="4"
                          fill="none"
                        />
                        <path
                          className="opacity-75"
                          fill="currentColor"
                          d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                        />
                      </svg>
                      Registrazione…
                    </>
                  ) : cassa?.is_open ? (
                    printerEnabled ? (
                      "Conferma · con stampa"
                    ) : (
                      "Conferma"
                    )
                  ) : (
                    "Apri cassa per confermare"
                  )}
                </button>
                {!canClose ? (
                  <p className="text-xs text-amber-200/90" role="status">
                    {closeBlockReason ??
                      (!cassa?.is_open
                        ? "Apri la cassa dalla barra sopra, poi conferma qui."
                        : items.length === 0
                          ? "Aggiungi almeno una riga al conto."
                          : null)}
                  </p>
                ) : (
                  <p className="text-center text-xs text-white/35 tabular-nums">
                    {paymentMethod === "cash" ? "Contanti" : "Carta / POS"} · €{" "}
                    {total.toFixed(2)}
                  </p>
                )}
                {renderDraftStatus("justify-center pt-1")}
              </div>
            </div>
          </aside>
        </div>
      </div>

      {/* Barra sticky telefono: totale + conferma sempre raggiungibili */}
      <div className="sm:hidden fixed inset-x-0 bottom-0 z-30 border-t border-white/[0.08] bg-[#1A0F0A]/95 backdrop-blur-sm px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center gap-3">
          <div className="min-w-0">
            <div className="text-[11px] text-white/45 truncate">
              {paymentMethod === "cash" ? "Contanti" : "Carta"} ·{" "}
              {items.length} {items.length === 1 ? "riga" : "righe"}
            </div>
            <div className="text-lg font-semibold tabular-nums text-[#f3d8b6]">
              € {total.toFixed(2)}
            </div>
          </div>
          <button
            type="button"
            disabled={!canClose || closing}
            onClick={handleClose}
            className={`ml-auto shrink-0 ${sczBtnPrimary} min-h-11 px-4`}
          >
            {closing ? "…" : canClose ? "Conferma" : "Bloccato"}
          </button>
        </div>
      </div>
    </div>
  );
}
