import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { buildQualifiedEvent, type Delivery } from "./event.ts";

const database = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);
const dataset = "1100154094855138";
const json = (body: object, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function send(delivery: Delivery, token: string) {
  if (delivery.already_sent) return { outcome: "already_sent" };
  let event;
  try {
    event = await buildQualifiedEvent(delivery);
  } catch (error) {
    if (error instanceof RangeError) {
      return { outcome: "failed", errorCode: error.message };
    }
    throw error;
  }
  try {
    const response = await fetch(
      `https://graph.facebook.com/v23.0/${dataset}/events`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ data: [event] }),
        signal: AbortSignal.timeout(15000),
      },
    );
    const receipt = await response.json().catch(() => null);
    const trace = receipt?.fbtrace_id ?? receipt?.error?.fbtrace_id ?? null;
    if (response.ok && receipt?.events_received === 1) {
      return { outcome: "sent", trace };
    }
    const expiredCredential = receipt?.error?.code === 190;
    const retry = response.ok || !receipt || response.status === 429 ||
      response.status >= 500 ||
      receipt?.error?.is_transient === true || expiredCredential;
    const errorCode =
      [receipt?.error?.code, receipt?.error?.error_subcode].filter(
        Number.isInteger,
      ).join("/") ||
      (response.ok
        ? "meta_receipt_unconfirmed"
        : `meta_http_${response.status}`);
    return { outcome: retry ? "retry" : "failed", trace, errorCode };
  } catch {
    return { outcome: "retry", errorCode: "meta_request_uncertain" };
  }
}

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }
  const key = request.headers.get("x-qualification-worker-key") ?? "";
  if (!/^[0-9a-f-]{72}$/.test(key)) return json({ error: "Unauthorized" }, 401);
  const { data: secret, error: secretError } = await database.rpc(
    "meta_qualified_worker_key",
  );
  if (secretError) {
    return json({ error: "Worker authentication unavailable" }, 503);
  }
  if (!secret || key !== secret) return json({ error: "Unauthorized" }, 401);
  const token = Deno.env.get("META_CAPI_TOKEN") ||
    Deno.env.get("WHATSAPP_TOKEN");
  if (!token) {
    return json({ error: "Baynest CAPI credential unavailable" }, 503);
  }
  const { data: entries, error } = await database.rpc(
    "claim_meta_qualified_stage",
  );
  if (error) return json({ error: "Could not claim Meta deliveries" }, 503);
  const results = await Promise.allSettled(
    (entries as Delivery[] ?? []).map(async (entry) => {
      const result = await send(entry, token);
      const saved = await database.rpc("finish_meta_qualified_stage", {
        p_lead_id: entry.lead_id,
        p_attempt: entry.attempts,
        p_outcome: result.outcome,
        p_trace_id: result.trace ?? null,
        p_error_code: result.errorCode ?? null,
      });
      if (saved.error || saved.data !== true) {
        throw new Error("Could not record the Meta delivery result");
      }
      return result.outcome;
    }),
  );
  const counts = {
    claimed: results.length,
    sent: 0,
    already_sent: 0,
    retry: 0,
    failed: 0,
    unrecorded: 0,
  };
  for (const result of results) {
    if (result.status === "rejected") counts.unrecorded++;
    else if (result.value in counts) {
      counts[result.value as keyof typeof counts]++;
    }
  }
  return json(counts, counts.unrecorded ? 503 : 200);
});
