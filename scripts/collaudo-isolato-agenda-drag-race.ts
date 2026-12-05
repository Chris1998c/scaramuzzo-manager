/**
 * Due drag rapidi: prima richiesta HTTP più lenta della seconda.
 * Verifica DB dopo "refresh" e rollback se il secondo PATCH fallisce.
 *
 * BASE_URL=http://127.0.0.1:3012 npx tsx scripts/collaudo-isolato-agenda-drag-race.ts
 */
import { createClient } from "@supabase/supabase-js";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import {
  createAppointmentLineMutator,
  resetAppointmentLineSaveQueuesForTests,
} from "../lib/agenda/appointmentLineSaveQueue";

const SALON_ID = 1;
const PREFIX = "COLLAUDO_DRAG_RACE_";
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const LOCAL_SERVICE =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const PIEGA = 9_201_001;

function toNoZ(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function todayAt(hour: number, minute = 0): string {
  const d = new Date();
  return toNoZ(new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0, 0));
}

function cookieHeader(store: { name: string; value: string }[]) {
  return store.map((c) => `${c.name}=${c.value}`).join("; ");
}

async function signIn(email: string) {
  const jar: { name: string; value: string }[] = [];
  const authClient = createServerClient(LOCAL_URL, LOCAL_ANON, {
    cookies: {
      getAll: () => jar,
      setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
        for (const c of cookiesToSet) {
          const idx = jar.findIndex((x) => x.name === c.name);
          if (idx >= 0) jar[idx] = { name: c.name, value: c.value };
          else jar.push({ name: c.name, value: c.value });
        }
      },
    },
  });
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const gen = await admin.auth.admin.generateLink({ type: "magiclink", email });
  if (gen.error || !gen.data?.properties?.hashed_token) throw new Error(gen.error?.message ?? "link");
  const verify = await authClient.auth.verifyOtp({
    type: "magiclink",
    token_hash: gen.data.properties.hashed_token,
  });
  if (verify.error || !verify.data.session) throw new Error(verify.error?.message ?? "otp");
  return jar;
}

async function api(
  baseUrl: string,
  jar: { name: string; value: string }[],
  path: string,
  init?: RequestInit,
) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader(jar),
      ...(init?.headers ?? {}),
    },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

function delay(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

async function readLineStart(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: { from: (table: string) => any },
  lineId: number,
): Promise<string> {
  const { data, error } = await admin
    .from("appointment_services")
    .select("start_time")
    .eq("id", lineId)
    .maybeSingle();
  if (error || !data) throw new Error(error?.message ?? "line missing");
  return String((data as { start_time: string }).start_time).replace(" ", "T").slice(0, 19);
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  resetAppointmentLineSaveQueuesForTests();

  console.log(`\n=== Drag race collaudo ===\nBASE_URL=${baseUrl}\n`);

  const jar = await signIn("reception.roma.isolato@example.com");
  const { data: old } = await admin
    .from("appointments")
    .select("id")
    .eq("salon_id", SALON_ID)
    .like("notes", `${PREFIX}%`);
  const oldIds = (old ?? []).map((r) => Number((r as { id: unknown }).id)).filter((n) => n > 0);
  if (oldIds.length) {
    await admin.from("appointment_services").delete().in("appointment_id", oldIds);
    await admin.from("appointments").delete().in("id", oldIds);
  }

  const { data: cust } = await admin.from("customers").select("id").limit(1).maybeSingle();
  const customerId = String((cust as { id?: unknown } | null)?.id ?? "");
  const t0 = todayAt(16, 0);
  const created = await api(baseUrl, jar, "/api/agenda/appointments", {
    method: "POST",
    body: JSON.stringify({
      salon_id: SALON_ID,
      customer_id: customerId,
      start_time: t0,
      notes: `${PREFIX}base`,
      services: [{ service_id: PIEGA, staff_id: 201 }],
    }),
  });
  const appointmentId = Number(created.json.appointment_id);
  if (!(created.status >= 200 && created.status < 300 && appointmentId > 0)) {
    console.log("FAIL create", created.status, created.json);
    process.exit(1);
  }
  const { data: lines } = await admin
    .from("appointment_services")
    .select("id, start_time, duration_minutes, staff_id")
    .eq("appointment_id", appointmentId)
    .order("start_time");
  const line = (lines ?? [])[0] as {
    id: number;
    start_time: string;
    duration_minutes: number;
    staff_id: number | null;
  };

  const t1 = toNoZ(new Date(new Date(t0).getTime() + 15 * 60_000));
  const t2 = toNoZ(new Date(new Date(t0).getTime() + 45 * 60_000));

  // --- A) Senza coda: prima HTTP ritardata arriva dopo la seconda → DB stale ---
  {
    const slow = (async () => {
      await delay(80);
      return api(baseUrl, jar, `/api/agenda/lines/${line.id}`, {
        method: "PATCH",
        body: JSON.stringify({ start_time: t1 }),
      });
    })();
    const fast = api(baseUrl, jar, `/api/agenda/lines/${line.id}`, {
      method: "PATCH",
      body: JSON.stringify({ start_time: t2 }),
    });
    const [a, b] = await Promise.all([slow, fast]);
    const after = await readLineStart(admin, line.id);
    console.log(
      JSON.stringify({
        case: "raw_out_of_order_http",
        first_status: a.status,
        second_status: b.status,
        db_after_refresh: after,
        expected_stale_if_last_write_wins: t1.slice(0, 19),
        intended_final: t2.slice(0, 19),
        discrepancy: after === t1.slice(0, 19),
      }),
    );
  }

  // Reset line to t0
  await api(baseUrl, jar, `/api/agenda/lines/${line.id}`, {
    method: "PATCH",
    body: JSON.stringify({ start_time: t0 }),
  });

  // --- B) Con mutator serializzato: UI immediata, DB = T2 dopo refresh ---
  {
    resetAppointmentLineSaveQueuesForTests();
    const ui: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let commits = 0;

    const mutator = createAppointmentLineMutator({
      appointmentId,
      applyLocal: (patch) => {
        if (patch.start_time) ui.push(patch.start_time);
      },
      commit: async (patch) => {
        commits += 1;
        const isFirst = commits === 1;
        if (isFirst) await firstGate;
        const res = await api(baseUrl, jar, `/api/agenda/lines/${line.id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        if (res.status >= 200 && res.status < 300) return { ok: true as const };
        return { ok: false as const, error: new Error(String(res.json.error ?? res.status)) };
      },
    });
    mutator.setServerSnapshot({
      start_time: t0,
      staff_id: line.staff_id,
      duration_minutes: line.duration_minutes,
    });

    // Simula: primo drag parte (in-flight), secondo drag subito dopo.
    // Per forzare "prima richiesta più lenta" teniamo il gate sul primo commit.
    const p1 = mutator.mutate({ start_time: t1 });
    await delay(5);
    const p2 = mutator.mutate({ start_time: t2 });
    releaseFirst();
    await Promise.all([p1, p2]);

    const db = await readLineStart(admin, line.id);
    console.log(
      JSON.stringify({
        case: "serialized_mutator_double_drag",
        ui_last: ui.at(-1),
        db_after_refresh: db,
        intended_final: t2.slice(0, 19),
        ok: db === t2.slice(0, 19) && ui.at(-1) === t2,
      }),
    );
  }

  // --- C) Secondo drag rifiutato → UI torna all'ultima posizione server ---
  {
    resetAppointmentLineSaveQueuesForTests();
    const ui: string[] = [];
    const mutator = createAppointmentLineMutator({
      appointmentId,
      applyLocal: (patch) => {
        if (patch.start_time) ui.push(patch.start_time);
      },
      commit: async (patch) => {
        if (patch.start_time === t1) {
          // staff inesistente → 400/403 dal server
          const res = await api(baseUrl, jar, `/api/agenda/lines/${line.id}`, {
            method: "PATCH",
            body: JSON.stringify({ start_time: patch.start_time, staff_id: 999999 }),
          });
          if (res.status >= 200 && res.status < 300) return { ok: true as const };
          return {
            ok: false as const,
            error: new Error(String(res.json.error ?? `reject ${res.status}`)),
          };
        }
        const res = await api(baseUrl, jar, `/api/agenda/lines/${line.id}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        if (res.status >= 200 && res.status < 300) return { ok: true as const };
        return { ok: false as const, error: new Error(String(res.json.error ?? res.status)) };
      },
    });

    // DB è a t2 dal caso B; allinea snapshot
    const serverNow = await readLineStart(admin, line.id);
    mutator.setServerSnapshot({
      start_time: serverNow,
      staff_id: 201,
      duration_minutes: line.duration_minutes,
    });

    await mutator.mutate({ start_time: t1 }); // rifiutato
    const db = await readLineStart(admin, line.id);
    console.log(
      JSON.stringify({
        case: "second_drag_rejected_rollback",
        ui_last: ui.at(-1),
        db_after_refresh: db,
        last_server_before_reject: serverNow,
        ok: ui.at(-1) === serverNow && db === serverNow,
      }),
    );
  }

  await admin.from("appointment_services").delete().eq("appointment_id", appointmentId);
  await admin.from("appointments").delete().eq("id", appointmentId);
  console.log("\nDONE\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
