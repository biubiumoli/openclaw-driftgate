export async function syncCrmWebhook() {
  const res = await fetch("/v3/webhooks/events");
  const evt = await res.json();
  return { ver: evt.payload_version, contact: evt.customer_email };
}
