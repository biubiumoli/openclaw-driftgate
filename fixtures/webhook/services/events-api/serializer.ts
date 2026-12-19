export function serializeWebhook(row: { event_id: string; payload_version: string; customer_email: string; event_type: string }) {
  return {
    event_id: row.event_id,
    payload_version: row.payload_version,
    customer_email: row.customer_email,
    event_type: row.event_type,
  };
}
