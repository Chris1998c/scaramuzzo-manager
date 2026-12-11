export type FiscalDocumentType =
  | "sale_receipt"
  | "void_receipt"
  | "return_receipt"
  | "z_report";

export type FiscalDocumentView = {
  id: number;
  document_type: FiscalDocumentType | string;
  fiscal_receipt_number: string | null;
  z_rep_number: string | null;
  printer_serial: string | null;
  receipt_iso_datetime: string | null;
  fiscal_receipt_date: string | null;
  fiscal_receipt_time: string | null;
  fiscal_receipt_amount: number | null;
  fiscal_print_job_id: number;
  job_status: string | null;
  created_at: string | null;
};

export type VoidVoidJobInfo = {
  job_id: number;
  status: string;
};

export type EmitReceiptPaymentSummary = {
  label: string;
  method: "cash" | "card" | "mixed";
  total_amount: number;
  cash_amount: number;
  card_amount: number;
};

export type EmitReceiptActiveJob = {
  id: number;
  status: string;
  error_message?: string | null;
};

export type EmitReceiptView = {
  action: "emit" | "retry" | "show_status" | "blocked";
  can_emit: boolean;
  can_retry: boolean;
  block_reason: string | null;
  retry_job_id: number | null;
  payment: EmitReceiptPaymentSummary | null;
  payment_error: string | null;
  active_job: EmitReceiptActiveJob | null;
};

export type FiscalDocumentBySaleResponse = {
  ok: boolean;
  error?: string;
  sale_id?: number;
  fiscal_status?: string | null;
  sale_status?: string | null;
  document: FiscalDocumentView | null;
  void_void_job?: VoidVoidJobInfo | null;
  /** Ultimo void_receipt cancelled/failed (per recovery dopo cancel processing). */
  cancelled_void_job?: VoidVoidJobInfo | null;
  uncertain_fiscal_void?: boolean;
  can_resolve_uncertain_void?: boolean;
  can_void_fiscal?: boolean;
  void_blocked_reason?: string | null;
  emit_receipt?: EmitReceiptView | null;
};
