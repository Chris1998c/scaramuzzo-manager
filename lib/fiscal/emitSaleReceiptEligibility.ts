import { isReconcileRequiredJob } from "@/lib/fiscal/fiscalJobCriticalList";
import type { ResolvedSaleReceiptPayment } from "@/lib/fiscal/resolveSaleReceiptPayment";

export type SaleReceiptJobSnapshot = {
  id: number;
  status: string;
  error_message?: string | null;
};

export type EmitSaleReceiptEligibilityInput = {
  saleStatus: string | null | undefined;
  fiscalStatus: string | null | undefined;
  hasSaleReceiptDocument: boolean;
  /** Ultimo job sale_receipt (qualsiasi stato), più recente. */
  latestSaleReceiptJob: SaleReceiptJobSnapshot | null;
  payment: ResolvedSaleReceiptPayment;
};

export type EmitSaleReceiptEligibility =
  | {
      action: "emit";
      can_emit: true;
      can_retry: false;
      block_reason: null;
      payment: Extract<ResolvedSaleReceiptPayment, { ok: true }>;
      active_job: null;
      retry_job_id: null;
    }
  | {
      action: "retry";
      can_emit: false;
      can_retry: true;
      block_reason: null;
      payment: Extract<ResolvedSaleReceiptPayment, { ok: true }>;
      active_job: SaleReceiptJobSnapshot;
      retry_job_id: number;
    }
  | {
      action: "show_status" | "blocked";
      can_emit: false;
      can_retry: false;
      block_reason: string;
      payment: Extract<ResolvedSaleReceiptPayment, { ok: true }> | null;
      active_job: SaleReceiptJobSnapshot | null;
      retry_job_id: null;
    };

function norm(s: string | null | undefined) {
  return String(s ?? "")
    .toLowerCase()
    .trim();
}

/**
 * Quando abilitare Emetti / Riprova / solo stato, senza riaprire la vendita.
 */
export function computeEmitSaleReceiptEligibility(
  input: EmitSaleReceiptEligibilityInput,
): EmitSaleReceiptEligibility {
  if (!input.payment.ok) {
    return {
      action: "blocked",
      can_emit: false,
      can_retry: false,
      block_reason: input.payment.error,
      payment: null,
      active_job: null,
      retry_job_id: null,
    };
  }
  const payment = input.payment;

  const saleStatus = norm(input.saleStatus) || "posted";
  if (saleStatus !== "posted") {
    return {
      action: "blocked",
      can_emit: false,
      can_retry: false,
      block_reason: `Vendita non emettibile (stato ledger: ${saleStatus}).`,
      payment,
      active_job: input.latestSaleReceiptJob,
      retry_job_id: null,
    };
  }

  if (input.hasSaleReceiptDocument) {
    return {
      action: "blocked",
      can_emit: false,
      can_retry: false,
      block_reason: "Scontrino già emesso: non è consentito emetterne un altro.",
      payment,
      active_job: input.latestSaleReceiptJob,
      retry_job_id: null,
    };
  }

  const fiscalStatus = norm(input.fiscalStatus);
  if (fiscalStatus === "printed") {
    return {
      action: "blocked",
      can_emit: false,
      can_retry: false,
      block_reason:
        "Stato fiscale già «stampato»: non emettere un secondo scontrino senza verifica.",
      payment,
      active_job: input.latestSaleReceiptJob,
      retry_job_id: null,
    };
  }
  if (fiscalStatus === "voided") {
    return {
      action: "blocked",
      can_emit: false,
      can_retry: false,
      block_reason: "Vendita annullata fiscalmente.",
      payment,
      active_job: input.latestSaleReceiptJob,
      retry_job_id: null,
    };
  }

  const job = input.latestSaleReceiptJob;
  const jobStatus = norm(job?.status);

  if (job && (jobStatus === "pending" || jobStatus === "processing")) {
    return {
      action: "show_status",
      can_emit: false,
      can_retry: false,
      block_reason:
        jobStatus === "processing"
          ? `Stampa in corso (job #${job.id}): attendere l’esito; non reinviare.`
          : `Job fiscale #${job.id} in coda: attendere la stampa.`,
      payment,
      active_job: job,
      retry_job_id: null,
    };
  }

  if (job && jobStatus === "completed") {
    return {
      action: "blocked",
      can_emit: false,
      can_retry: false,
      block_reason:
        "Job di scontrino già completato: non emettere un altro senza documento da riconciliare.",
      payment,
      active_job: job,
      retry_job_id: null,
    };
  }

  if (job && jobStatus === "failed") {
    const uncertain = isReconcileRequiredJob({
      id: job.id,
      created_at: "",
      salon_id: 0,
      kind: "sale_receipt",
      status: "failed",
      sale_id: null,
      cash_session_id: null,
      attempts: 0,
      error_message: job.error_message ?? null,
      locked_at: null,
      completed_at: null,
      document: null,
    });
    if (uncertain) {
      return {
        action: "blocked",
        can_emit: false,
        can_retry: false,
        block_reason:
          "Esito stampa incerto: verificare sulla Epson prima di qualsiasi reinvio.",
        payment,
        active_job: job,
        retry_job_id: null,
      };
    }
    // Fallimento con mancata emissione certa → Riprova stampa sullo stesso job.
    return {
      action: "retry",
      can_emit: false,
      can_retry: true,
      block_reason: null,
      payment,
      active_job: job,
      retry_job_id: job.id,
    };
  }

  // Nessun documento, nessun job attivo (o cancelled): nuova emissione sulla stessa vendita.
  return {
    action: "emit",
    can_emit: true,
    can_retry: false,
    block_reason: null,
    payment,
    active_job: null,
    retry_job_id: null,
  };
}
