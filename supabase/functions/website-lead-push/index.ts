import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import webpush from "npm:web-push@3.6.7";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);
const response = (body: object, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

type Delivery = {
  enquiry_id: string;
  subscription_id: string;
  attempts: number;
  endpoint: string;
  p256dh: string;
  auth: string;
};

function isPushEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    const host = url.hostname;
    return url.protocol === "https:" && !url.port && !url.username &&
      !url.password && (
        host === "fcm.googleapis.com" ||
        host === "updates.push.services.mozilla.com" ||
        host.endsWith(".push.apple.com") || host.endsWith(".notify.windows.com")
      );
  } catch {
    return false;
  }
}

async function deliver(row: Delivery) {
  let outcome = "sent";
  let removeDevice = false;
  if (!isPushEndpoint(row.endpoint)) {
    outcome = "invalid_device";
  } else {
    try {
      await webpush.sendNotification(
        {
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
        },
        JSON.stringify({
          title: "New website enquiry",
          body: "Open Baynest CRM to view the lead.",
          url: `/?websiteEnquiry=${row.enquiry_id}`,
          tag: `website-enquiry-${row.enquiry_id}`,
          renotify: false,
        }),
        { TTL: 3600, urgency: "high", timeout: 8000 },
      );
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      removeDevice = status === 404 || status === 410;
      outcome = removeDevice ? "invalid_device" : "failed";
    }
  }

  const retry = outcome === "failed" && row.attempts < 5;
  const { error: updateError } = await db.from("website_push_deliveries")
    .update(
      retry
        ? {
          available_at: new Date(Date.now() + row.attempts * 60_000)
            .toISOString(),
        }
        : { outcome, finished_at: new Date().toISOString() },
    )
    .eq("enquiry_id", row.enquiry_id).eq("subscription_id", row.subscription_id)
    .eq("attempts", row.attempts).is("finished_at", null);
  if (updateError) throw new Error("Could not update website push delivery.");
  // Browser subscriptions removed by their push service can no longer receive alerts.
  if (removeDevice) {
    await db.from("push_subscriptions").delete()
      .eq("id", row.subscription_id).eq("website_leads", true);
  }
  return outcome;
}

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return response({ error: "Method not allowed." }, 405);
  }
  const key = request.headers.get("x-website-push-key") ?? "";
  if (!/^[0-9a-f-]{72}$/.test(key)) {
    return response({ error: "Unauthorized." }, 401);
  }
  const { data: settings, error: configError } = await db.rpc(
    "website_push_worker_config",
  );
  if (configError) {
    return response({ error: "Website push settings unavailable." }, 503);
  }
  if (settings?.baynest_website_push_cron !== key) {
    return response({ error: "Unauthorized." }, 401);
  }
  if (!settings.baynest_website_push_vapid) {
    return response({ error: "Website push keys are unavailable." }, 503);
  }
  try {
    const { publicKey, privateKey } = JSON.parse(
      settings.baynest_website_push_vapid,
    );
    webpush.setVapidDetails(
      "https://waba.baynestrealty.com/",
      publicKey,
      privateKey,
    );
    const { data: deliveries, error } = await db.rpc("claim_website_push");
    if (error) {
      return response({ error: "Could not claim website notifications." }, 503);
    }
    const results = await Promise.allSettled((deliveries ?? []).map(deliver));
    const recorded = results.filter((result) => result.status === "fulfilled");
    return response({
      claimed: results.length,
      sent: recorded.filter((result) => result.value === "sent").length,
      failed: recorded.filter((result) => result.value !== "sent").length,
      unrecorded: results.length - recorded.length,
    });
  } catch {
    return response({ error: "Website push worker failed." }, 503);
  }
});
