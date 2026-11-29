import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, beforeAll, afterAll, vi } from "vitest";

const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_CONTAINER = "supabase_db_scaramuzzo-manager";
const MIGRATION =
  "supabase/migrations/20261129120000_create_appointment_with_services_atomic.sql";

// Fixture-only local Supabase: always pin demo keys/URL before any route/client import.
process.env.NEXT_PUBLIC_SUPABASE_URL = LOCAL_SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = LOCAL_ANON_KEY;
process.env.SUPABASE_SERVICE_ROLE_KEY = LOCAL_SERVICE_ROLE_KEY;

vi.mock("@/lib/supabaseServer", () => ({
  createServerSupabase: vi.fn(),
}));

vi.mock("@/lib/getUserAccess", () => ({
  getUserAccess: vi.fn(),
}));

vi.mock("@/lib/agenda/assertStaffSchedule", async () => {
  const actual = await vi.importActual<typeof import("@/lib/agenda/assertStaffSchedule")>(
    "@/lib/agenda/assertStaffSchedule",
  );
  return {
    ...actual,
    assertStaffScheduledForStartTime: vi.fn(async () => undefined),
  };
});

import { STAFF_SLOT_CONFLICT_MESSAGE } from "@/lib/agenda/assertStaffSlotFree";

type SeedIds = {
  salonId: number;
  staffId: number;
  service1Id: number;
  service2Id: number;
  customerId: string;
};

function q(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A"],
    { input: sql, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function sql(value: string): string {
  return value.replace(/'/g, "''");
}

function counts(ids: SeedIds) {
  const row = q(`
    SELECT
      (SELECT count(*)::text FROM public.appointments WHERE salon_id = ${ids.salonId} AND customer_id = '${ids.customerId}') || ',' ||
      (SELECT count(*)::text
         FROM public.appointment_services s
         JOIN public.appointments a ON a.id = s.appointment_id
        WHERE a.salon_id = ${ids.salonId}
          AND a.customer_id = '${ids.customerId}');
  `);
  const [appointments, services] = row.split(",");
  return { appointments: Number(appointments), services: Number(services) };
}

function requestResidualCounts(ids: SeedIds, notes: string, startTime: string) {
  const row = q(`
    SELECT
      (SELECT count(*)::text
         FROM public.appointments
        WHERE salon_id = ${ids.salonId}
          AND customer_id = '${ids.customerId}'
          AND coalesce(notes, '') = '${sql(notes)}'
          AND start_time = '${startTime}'::timestamp) || ',' ||
      (SELECT count(*)::text
         FROM public.appointment_services s
         JOIN public.appointments a ON a.id = s.appointment_id
        WHERE a.salon_id = ${ids.salonId}
          AND a.customer_id = '${ids.customerId}'
          AND coalesce(a.notes, '') = '${sql(notes)}'
          AND a.start_time = '${startTime}'::timestamp);
  `);
  const [appointments, services] = row.split(",");
  return { appointments: Number(appointments), services: Number(services) };
}

function installPersistenceFailureTrigger() {
  q(`
    CREATE OR REPLACE FUNCTION public.test_force_create_appointment_service_failure()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
      v_notes text;
    BEGIN
      SELECT a.notes INTO v_notes
      FROM public.appointments a
      WHERE a.id = NEW.appointment_id;

      IF v_notes = '__route_conflict__' THEN
        RAISE EXCEPTION '${STAFF_SLOT_CONFLICT_MESSAGE}';
      ELSIF v_notes = '__route_500__' THEN
        RAISE EXCEPTION 'forced generic failure during appointment_services insert';
      END IF;

      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS trg_test_force_create_appointment_service_failure
      ON public.appointment_services;

    CREATE TRIGGER trg_test_force_create_appointment_service_failure
    BEFORE INSERT ON public.appointment_services
    FOR EACH ROW
    EXECUTE FUNCTION public.test_force_create_appointment_service_failure();
  `);
}

function cleanup(ids: SeedIds) {
  q(`
    DROP TRIGGER IF EXISTS trg_test_force_create_appointment_service_failure
      ON public.appointment_services;
    DROP FUNCTION IF EXISTS public.test_force_create_appointment_service_failure();

    DELETE FROM public.appointment_services
    WHERE appointment_id IN (
      SELECT id FROM public.appointments
      WHERE salon_id = ${ids.salonId}
         OR customer_id = '${ids.customerId}'
    );

    DELETE FROM public.appointments
    WHERE salon_id = ${ids.salonId}
       OR customer_id = '${ids.customerId}';

    DELETE FROM public.staff_salons WHERE staff_id = ${ids.staffId};
    DELETE FROM public.staff WHERE id = ${ids.staffId};
    DELETE FROM public.service_prices
    WHERE salon_id = ${ids.salonId}
      AND service_id IN (${ids.service1Id}, ${ids.service2Id});
    DELETE FROM public.services WHERE id IN (${ids.service1Id}, ${ids.service2Id});
    DELETE FROM public.customers WHERE id = '${ids.customerId}';
    DELETE FROM public.salons WHERE id = ${ids.salonId};
  `);
}

function seed(ids: SeedIds) {
  cleanup(ids);
  q(`
    INSERT INTO public.salons (id, name)
    VALUES (${ids.salonId}, 'Test Atomic Create ${ids.salonId}');

    INSERT INTO public.customers (
      id, first_name, last_name, phone, customer_code, marketing_whatsapp_opt_in
    ) VALUES (
      '${ids.customerId}', 'Atomic', 'Route', '39${ids.salonId}', 'ATOMIC-${ids.salonId}', false
    );

    INSERT INTO public.staff (
      id, salon_id, name, role, active, staff_code, mobile_enabled
    ) VALUES (
      ${ids.staffId}, ${ids.salonId}, 'Atomic Staff', 'stylist', true, 'STAFF-${ids.salonId}', false
    );

    INSERT INTO public.staff_salons (staff_id, salon_id)
    VALUES (${ids.staffId}, ${ids.salonId});

    INSERT INTO public.services (
      id, name, price, duration, active, duration_active, duration_processing,
      need_processing, vat_rate, is_active, visible_in_agenda, visible_in_cash, visible_in_customer_app
    ) VALUES
      (${ids.service1Id}, 'Atomic Service 1', 25, 20, true, 20, 0, false, 22, true, true, true, false),
      (${ids.service2Id}, 'Atomic Service 2', 20, 30, true, 30, 0, false, 22, true, true, true, false);

    INSERT INTO public.service_prices (salon_id, service_id, price)
    VALUES
      (${ids.salonId}, ${ids.service1Id}, 25),
      (${ids.salonId}, ${ids.service2Id}, 20);
  `);
  installPersistenceFailureTrigger();
}

async function assertLocalSupabaseReady(): Promise<void> {
  if (process.env.NEXT_PUBLIC_SUPABASE_URL !== LOCAL_SUPABASE_URL) {
    throw new Error("Local fixture requires NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321");
  }
  if (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY !== LOCAL_ANON_KEY) {
    throw new Error("Local fixture requires the demo anon key");
  }
  if (process.env.SUPABASE_SERVICE_ROLE_KEY !== LOCAL_SERVICE_ROLE_KEY) {
    throw new Error("Local fixture requires the demo service_role key");
  }

  let reachable = false;
  try {
    const res = await fetch(`${LOCAL_SUPABASE_URL}/rest/v1/`, {
      headers: {
        apikey: LOCAL_ANON_KEY,
        Authorization: `Bearer ${LOCAL_ANON_KEY}`,
      },
    });
    reachable = res.ok || res.status === 200 || res.status === 404;
  } catch {
    reachable = false;
  }
  if (!reachable) {
    throw new Error("Local Supabase at http://127.0.0.1:54321 is not reachable; aborting before requests");
  }

  try {
    execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", DB_CONTAINER], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`Local DB container ${DB_CONTAINER} is not running; aborting before requests`);
  }
}

async function postCreate(body: Record<string, unknown>) {
  const { POST } = await import("@/app/api/agenda/appointments/route");
  const req = new Request("http://localhost/api/agenda/appointments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await POST(req);
  const json = await res.json();
  return { status: res.status, json };
}

describe("POST /api/agenda/appointments on local Supabase", () => {
  const base = Math.floor(Date.now() % 1_000_000);
  const ids: SeedIds = {
    salonId: 700000 + base,
    staffId: 710000 + base,
    service1Id: 720000 + base,
    service2Id: 730000 + base,
    customerId: randomUUID(),
  };

  beforeAll(async () => {
    await assertLocalSupabaseReady();
    q(readFileSync(MIGRATION, "utf8"));
    seed(ids);
  });

  afterAll(() => {
    cleanup(ids);
  });

  it("creates multi-service, returns 200, and rolls back 409/500 failures inside RPC", async () => {
    await assertLocalSupabaseReady();
    const { createServerSupabase } = await import("@/lib/supabaseServer");
    const { getUserAccess } = await import("@/lib/getUserAccess");

    vi.mocked(createServerSupabase).mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({
          data: { user: { id: randomUUID(), email: "route-local@test.invalid" } },
          error: null,
        })),
      },
    } as never);
    vi.mocked(getUserAccess).mockResolvedValue({
      role: "coordinator",
      allowedSalonIds: [ids.salonId],
      allowedSalons: [{ id: ids.salonId, name: `Test Atomic Create ${ids.salonId}` }],
      defaultSalonId: ids.salonId,
      staffId: null,
      staffSalonId: ids.salonId,
    });

    const beforeSuccess = counts(ids);
    expect(beforeSuccess).toEqual({ appointments: 0, services: 0 });

    const success = await postCreate({
      salon_id: ids.salonId,
      customer_id: ids.customerId,
      start_time: "2026-12-01T10:00:00",
      notes: "ok",
      services: [
        { service_id: ids.service1Id, staff_id: ids.staffId, duration_minutes: 1, price: 0, vat_rate: 0 },
        { service_id: ids.service2Id, staff_id: ids.staffId, duration_minutes: 1, price: 0, vat_rate: 0 },
      ],
    });
    expect(success.status).toBe(200);
    expect(success.json).toMatchObject({ ok: true });
    const appointmentId = Number(success.json.appointment_id);
    expect(appointmentId).toBeGreaterThan(0);

    expect(counts(ids)).toEqual({ appointments: 1, services: 2 });
    expect(
      q(`
        SELECT start_time::text || '|' || end_time::text || '|' || coalesce(staff_id::text, '')
        FROM public.appointments
        WHERE id = ${appointmentId};
      `),
    ).toBe(`2026-12-01 10:00:00|2026-12-01 10:50:00|${ids.staffId}`);
    expect(
      q(`
        SELECT string_agg(
          service_id::text || '@' || start_time::text || '+' || duration_minutes::text || '#' || coalesce(staff_id::text, ''),
          ',' ORDER BY start_time, id
        )
        FROM public.appointment_services
        WHERE appointment_id = ${appointmentId};
      `),
    ).toBe(
      `${ids.service1Id}@2026-12-01 10:00:00+20#${ids.staffId},${ids.service2Id}@2026-12-01 10:20:00+30#${ids.staffId}`,
    );

    const beforeConflict = counts(ids);
    const conflict = await postCreate({
      salon_id: ids.salonId,
      customer_id: ids.customerId,
      start_time: "2026-12-01T12:00:00",
      notes: "__route_conflict__",
      services: [
        { service_id: ids.service1Id, staff_id: ids.staffId, duration_minutes: 1, price: 0, vat_rate: 0 },
      ],
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toEqual({ error: STAFF_SLOT_CONFLICT_MESSAGE });
    expect(counts(ids)).toEqual(beforeConflict);
    expect(requestResidualCounts(ids, "__route_conflict__", "2026-12-01 12:00:00")).toEqual({
      appointments: 0,
      services: 0,
    });

    const before500 = counts(ids);
    const failure = await postCreate({
      salon_id: ids.salonId,
      customer_id: ids.customerId,
      start_time: "2026-12-01T14:00:00",
      notes: "__route_500__",
      services: [
        { service_id: ids.service1Id, staff_id: ids.staffId, duration_minutes: 1, price: 0, vat_rate: 0 },
      ],
    });
    expect(failure.status).toBe(500);
    expect(failure.json).toEqual({ error: "Errore creazione appuntamento" });
    expect(failure.json).not.toHaveProperty("details");
    expect(counts(ids)).toEqual(before500);
    expect(requestResidualCounts(ids, "__route_500__", "2026-12-01 14:00:00")).toEqual({
      appointments: 0,
      services: 0,
    });
  }, 120_000);
});
