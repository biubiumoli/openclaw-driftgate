CREATE TABLE public.webhook_deliveries (
  event_id UUID PRIMARY KEY,
  payload_version VARCHAR(16) NOT NULL DEFAULT 'v2',
  customer_email VARCHAR(255) NOT NULL,
  event_type VARCHAR(64) NOT NULL
);
