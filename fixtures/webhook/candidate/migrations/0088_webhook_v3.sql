ALTER TABLE public.webhook_deliveries
  RENAME COLUMN payload_version TO schema_version;

ALTER TABLE public.webhook_deliveries
  DROP COLUMN customer_email;
