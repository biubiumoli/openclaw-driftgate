-- PR #418 candidate migration: Billing v2 currency & tax cleanup
ALTER TABLE public.invoices
  RENAME COLUMN currency_code TO currency;

ALTER TABLE public.invoices
  DROP COLUMN legacy_tax_rate,
  ALTER COLUMN amount_cents TYPE NUMERIC(8, 2),
  ADD COLUMN tax_jurisdiction VARCHAR(16) NOT NULL;
