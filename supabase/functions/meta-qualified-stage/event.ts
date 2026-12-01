export type Delivery = {
  lead_id: string;
  contact_id: string;
  occurred_at: string;
  attempts: number;
  contact_name: string | null;
  first_name: string | null;
  last_name: string | null;
  already_sent: boolean;
  still_linked: boolean;
};

const encoder = new TextEncoder();
const normalizeName = (value?: string | null) =>
  (value ?? "").normalize("NFC").trim().toLowerCase().replace(/[^\p{L}]/gu, "");

async function hash(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(
    new Uint8Array(bytes),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function buildQualifiedEvent(
  delivery: Delivery,
  now = Date.now(),
) {
  const occurredAt = Date.parse(delivery.occurred_at);
  if (
    !Number.isFinite(occurredAt) || occurredAt <= now - 7 * 86400000 ||
    occurredAt > now
  ) {
    throw new RangeError("event_time_outside_meta_window");
  }
  if (!delivery.still_linked || !/^[0-9]{8,}$/.test(delivery.lead_id)) {
    throw new RangeError("meta_lead_id_not_verified");
  }
  const parts = (delivery.contact_name ?? "").trim().split(/\s+/);
  const first = normalizeName(delivery.first_name || parts[0]);
  const last = normalizeName(
    delivery.last_name || (parts.length > 1 ? parts.at(-1) : null),
  );
  return {
    event_name: "Qualified",
    event_time: Math.floor(occurredAt / 1000),
    event_id: `baynest-qualified-${delivery.lead_id}`,
    action_source: "system_generated",
    user_data: {
      lead_id: delivery.lead_id,
      external_id: [await hash(delivery.contact_id)],
      ...(first ? { fn: [await hash(first)] } : {}),
      ...(last ? { ln: [await hash(last)] } : {}),
    },
    custom_data: { event_source: "crm", lead_event_source: "Baynest WABA CRM" },
  };
}
