export async function formatSlackNotice() {
  const res = await fetch("/v3/webhooks/events");
  const { payload_version, event_type } = await res.json();
  return `[${payload_version}] ${event_type}`;
}
