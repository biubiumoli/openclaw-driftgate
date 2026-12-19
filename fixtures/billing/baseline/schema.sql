-- Baseline schema for billing-platform (main branch)
CREATE TABLE public.invoices (
  id UUID PRIMARY KEY,
  customer_id UUID NOT NULL,
  amount_cents NUMERIC(12, 2) NOT NULL,
  currency_code VARCHAR(3) NOT NULL DEFAULT 'USD',
  legacy_tax_rate NUMERIC(5, 4) NOT NULL DEFAULT 0.0000,
  status VARCHAR(24) NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
