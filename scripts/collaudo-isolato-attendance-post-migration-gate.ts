/**
 * Post-migrazione: Team App clock ancora ok; clock manuale solo via API auth.
 * BASE_URL=http://127.0.0.1:3012 npx tsx scripts/collaudo-isolato-attendance-post-migration-gate.ts
 */
import Module from "node:module";
const _req = Module.prototype.require;
Module.prototype.require = function (id: string) {
  if (id === "server-only") return {};
  return _req.apply(this, arguments as unknown as [string]);
};

import { createClient } from "@supabase/supabase-js";
import { signMobileToken } from "../lib/mobileSession";

const SALON_ID = 1;
const STAFF_ID = 201;
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_SERVICE =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";

type Step = { step: string; status: "PASS" | "FAIL"; detail?: string };
const results: Step[] = [];
function log(step: string, status: "PASS" | "FAIL", detail?: string) {
  results.push({ step, status, detail });
  console.log(`${status} ${step}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const baseUrl = (process.env.BASE_URL ?? "http://127.0.0.1:3012").replace(/\/$/, "");
  if (!process.env.MOBILE_JWT_SECRET?.trim()) {
    process.env.MOBILE_JWT_SECRET = "isolato-mobile-jwt-secret-for-collaudo";
  }

  const admin = createClient(LOCAL_URL, LOCAL_SERVICE, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const anon = createClient(LOCAL_URL, LOCAL_ANON, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`\n=== Post-migration attendance gate ===\nBASE_URL=${baseUrl}\n`);

  // Ensure Team App staff can clock: mobile_enabled + salon coords for geofence
  await admin.from("staff").update({ mobile_enabled: true }).eq("id", STAFF_ID);
  await admin.from("staff_salons").upsert({ staff_id: STAFF_ID, salon_id: SALON_ID });
  await admin
    .from("salons")
    .update({ lat: 41.9028, lng: 12.4964 })
    .eq("id", SALON_ID);

  await admin.from("attendance_logs").delete().eq("staff_id", STAFF_ID);

  // 1) RPC mobile (stesso insert della Team App) dopo migrazione source/recorded_by
  const { data: rpcData, error: rpcErr } = await admin.rpc("mobile_attendance_clock_insert", {
    p_staff_id: STAFF_ID,
    p_salon_id: SALON_ID,
    p_latitude: 41.9028,
    p_longitude: 12.4964,
    p_accuracy_m: 12,
    p_device_id: "gate-device",
    p_app_version: "gate-app",
    p_min_interval_seconds: 0,
  });
  const { data: row } = await admin
    .from("attendance_logs")
    .select("id,type,source,recorded_by_user_id,latitude,longitude")
    .eq("staff_id", STAFF_ID)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const rpcOk =
    !rpcErr &&
    (rpcData as { new_status?: string })?.new_status === "in" &&
    String((row as { type?: string } | null)?.type) === "in" &&
    String((row as { source?: string } | null)?.source) === "team_app" &&
    (row as { recorded_by_user_id?: string | null } | null)?.recorded_by_user_id == null;
  log("1.mobile-rpc-after-migration", rpcOk ? "PASS" : "FAIL", rpcErr?.message ?? JSON.stringify({ rpcData, row }));

  // 2) HTTP Team App /api/mobile/attendance/clock (GPS + geofence)
  // Clear logs so min-interval from step 1 cannot block HTTP clock.
  await admin.from("attendance_logs").delete().eq("staff_id", STAFF_ID);
  const token = signMobileToken({ sid: STAFF_ID, salon_id: SALON_ID, salon_ids: [SALON_ID] });
  const clockRes = await fetch(`${baseUrl}/api/mobile/attendance/clock`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      lat: 41.9028,
      lng: 12.4964,
      accuracy: 10,
      is_mocked: false,
      device_id: "gate-http",
      app_version: "gate-http",
    }),
  });
  const clockJson = (await clockRes.json().catch(() => ({}))) as Record<string, unknown>;
  const httpOk =
    clockRes.status === 200 &&
    (clockJson.success === true || clockJson.new_status === "out" || clockJson.new_status === "in");
  log(
    "2.mobile-http-clock",
    httpOk ? "PASS" : "FAIL",
    `${clockRes.status} ${JSON.stringify(clockJson)}`,
  );

  // 3) Manual clock API senza auth → 401
  const noAuth = await fetch(`${baseUrl}/api/attendance/clock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ staff_id: STAFF_ID, salon_id: SALON_ID, expected_type: "in" }),
  });
  log("3.manual-api-no-auth", noAuth.status === 401 ? "PASS" : "FAIL", String(noAuth.status));

  const noAuthLive = await fetch(`${baseUrl}/api/attendance/live-status?salon_id=${SALON_ID}`);
  log(
    "4.live-status-no-auth",
    noAuthLive.status === 401 ? "PASS" : "FAIL",
    String(noAuthLive.status),
  );

  // 4) Anon non può inserire su attendance_logs né eseguire RPC reception
  const { error: anonInsErr } = await anon.from("attendance_logs").insert({
    staff_id: STAFF_ID,
    salon_id: SALON_ID,
    type: "in",
    source: "reception",
  });
  log(
    "5.anon-direct-insert-denied",
    anonInsErr != null ? "PASS" : "FAIL",
    anonInsErr?.message ?? "insert unexpectedly ok",
  );

  const { error: anonRpcErr } = await anon.rpc("reception_attendance_clock_insert", {
    p_staff_id: STAFF_ID,
    p_salon_id: SALON_ID,
    p_expected_type: "out",
    p_recorded_by_user_id: "00000000-0000-0000-0000-000000000001",
    p_min_interval_seconds: 0,
  });
  log(
    "6.anon-reception-rpc-denied",
    anonRpcErr != null ? "PASS" : "FAIL",
    anonRpcErr?.message ?? "rpc unexpectedly ok",
  );

  const failed = results.filter((r) => r.status === "FAIL");
  console.log(`\n=== Summary: ${results.length - failed.length}/${results.length} PASS ===\n`);
  if (failed.length) {
    for (const f of failed) console.log(`FAIL ${f.step}: ${f.detail ?? ""}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
