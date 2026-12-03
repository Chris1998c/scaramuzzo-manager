import { beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";

const LOCAL_SUPABASE_URL = "http://127.0.0.1:54321";
const LOCAL_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE_ROLE_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_CONTAINER = "supabase_db_scaramuzzo-manager";

process.env.NEXT_PUBLIC_SUPABASE_URL = LOCAL_SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = LOCAL_ANON_KEY;
process.env.SUPABASE_SERVICE_ROLE_KEY = LOCAL_SERVICE_ROLE_KEY;

vi.mock("@/lib/supabaseServer", () => ({ createServerSupabase: vi.fn() }));
vi.mock("@/lib/getUserAccess", () => ({ getUserAccess: vi.fn() }));
vi.mock("@/lib/printBridgeHealth", () => ({
  checkPrintBridgeReachable: vi.fn(async () => ({
    ok: false,
    error: "simulated",
  })),
}));

const APPT = 99902;
const SALON = 1;
const ERBE = 9104;
const STAFF_A = 201; // Agenda
const STAFF_B = 202; // Cassa effettivo
const USER = "d80aa225-b7e1-4480-af0f-22f011b0fbff";
const CUSTOMER = "11111111-1111-4111-8111-111111111101";

function q(sql: string): string {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      DB_CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-t",
      "-A",
    ],
    { input: sql, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  )
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

describe("Cassa A→B attribution + sconto cassa globale", () => {
  beforeAll(async () => {
    const res = await fetch(`${LOCAL_SUPABASE_URL}/rest/v1/`, {
      headers: {
        apikey: LOCAL_ANON_KEY,
        Authorization: `Bearer ${LOCAL_ANON_KEY}`,
      },
    });
    if (!(res.ok || res.status === 404)) {
      throw new Error("Supabase locale non raggiungibile");
    }

    q(`
      DELETE FROM public.appointment_services WHERE appointment_id = ${APPT};
      DELETE FROM public.appointments WHERE id = ${APPT};
      -- Slot lontano: evita collisione enforce_appointment_service_staff_slot
      INSERT INTO public.appointments (
        id, salon_id, customer_id, staff_id, start_time, end_time, status, source
      ) VALUES (
        ${APPT}, ${SALON}, '${CUSTOMER}', ${STAFF_A},
        '2030-06-15 10:00:00+02', '2030-06-15 10:45:00+02', 'in_sala', 'booking'
      );
      INSERT INTO public.appointment_services (
        appointment_id, service_id, staff_id, start_time, duration_minutes, price, vat_rate,
        duration_active, duration_processing, need_processing
      ) VALUES (
        ${APPT}, ${ERBE}, ${STAFF_A}, '2030-06-15 10:00:00+02', 45, 69, 22, 45, 0, false
      );
      UPDATE public.cash_sessions
      SET status='open', printer_enabled=true
      WHERE salon_id=${SALON} AND status='open';
      INSERT INTO public.fiscal_profiles (
        salon_id, legal_name, vat_number, printer_model, printer_serial, valid_from, is_active
      )
      SELECT ${SALON}, 'Roma Isolato Test', 'IT00000000000', 'EPSON', 'ISO-1', CURRENT_DATE - 1, true
      WHERE NOT EXISTS (
        SELECT 1 FROM public.fiscal_profiles WHERE salon_id=${SALON} AND is_active
      );
    `);

    const { createServerSupabase } = await import("@/lib/supabaseServer");
    const { getUserAccess } = await import("@/lib/getUserAccess");
    vi.mocked(createServerSupabase).mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({
          data: {
            user: { id: USER, email: "reception.roma.isolato@example.com" },
          },
          error: null,
        })),
      },
    } as never);
    vi.mocked(getUserAccess).mockResolvedValue({
      role: "reception",
      allowedSalonIds: [SALON],
      allowedSalons: [{ id: SALON, name: "Roma Isolato" }],
      defaultSalonId: SALON,
      staffId: 207,
      staffSalonId: SALON,
    });
  });

  it("Agenda resta A; Report mostra nome B; totale UI=salvato=fiscale", async () => {
    const agendaBefore = q(`
      SELECT staff_id::text || '|' || (SELECT name FROM public.staff WHERE id=staff_id)
      FROM public.appointment_services
      WHERE appointment_id=${APPT} AND service_id=${ERBE};
    `);
    expect(agendaBefore).toBe(`${STAFF_A}|Staff Isolato`);

    const { POST } = await import("@/app/api/cassa/close/route");
    // Subtotale 69; sconto cassa 13 € (dopo override da 15% su scenario 87 analogo)
    // Qui: unit 69, sconto globale 13 → totale 56. Per lo scenario 87 usiamo qty logic:
    // Erbe 69 + Piega non serve: usiamo unit_price 87 su Erbe per l’esempio €87 / 15% / €13.
    const body = {
      appointment_id: APPT,
      payment_method: "cash",
      global_discount: Number(((13 / 87) * 100).toFixed(4)),
      lines: [
        {
          kind: "service",
          id: ERBE,
          qty: 1,
          unit_price: 87,
          discount: 0,
          discount_eur: 0,
          staff_id: STAFF_B,
        },
      ],
    };
    const res = await POST(
      new Request("http://localhost/api/cassa/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    const saleId = Number(json.sale_id);
    expect(saleId).toBeGreaterThan(0);

    const sale = q(`
      SELECT trim(to_char(total_amount,'FM999999990.00')) || '|' ||
             trim(to_char(discount,'FM999999990.00'))
      FROM public.sales WHERE id=${saleId};
    `);
    expect(sale).toBe("74.00|13.00");

    const item = q(`
      SELECT si.staff_id::text || '|' || st.name || '|' ||
             trim(to_char(si.price,'FM999999990.00')) || '|' ||
             trim(to_char(si.discount,'FM999999990.00'))
      FROM public.sale_items si
      JOIN public.staff st ON st.id = si.staff_id
      WHERE si.sale_id=${saleId} AND si.service_id=${ERBE};
    `);
    expect(item).toBe(`${STAFF_B}|Staff Isolato B|87.00|0.00`);

    const report = q(`
      SELECT staff_id::text || '|' || staff_name || '|' ||
             trim(to_char(price,'FM999999990.00')) || '|' ||
             trim(to_char(item_discount,'FM999999990.00')) || '|' ||
             trim(to_char(line_total_gross,'FM999999990.00'))
      FROM public.report_rows(${SALON}, CURRENT_DATE, CURRENT_DATE, NULL, NULL, NULL)
      WHERE sale_id=${saleId} AND service_id=${ERBE};
    `);
    // Sconto cassa ripartito sulla riga → item_discount 13, incasso 74
    expect(report).toBe(`${STAFF_B}|Staff Isolato B|87.00|13.00|74.00`);

    const fiscal = q(`
      SELECT coalesce(payload->>'total_amount','')
      FROM public.fiscal_print_jobs WHERE sale_id=${saleId} LIMIT 1;
    `);
    expect(fiscal).toBe("74");

    const agendaAfter = q(`
      SELECT staff_id::text || '|' || (SELECT name FROM public.staff WHERE id=staff_id)
      FROM public.appointment_services
      WHERE appointment_id=${APPT} AND service_id=${ERBE};
    `);
    expect(agendaAfter).toBe(`${STAFF_A}|Staff Isolato`);

    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify(
        { saleId, sale, item, report, fiscal: fiscal || null, agendaAfter },
        null,
        2,
      ),
    );
  });
});
