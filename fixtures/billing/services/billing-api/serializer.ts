// Billing API serializer bridging PostgreSQL invoices rows to OpenAPI Invoice responses.
export interface InvoiceRow {
  id: string;
  customer_id: string;
  amount_cents: number;
  currency_code: string;
  legacy_tax_rate: number;
  status: string;
}

export function serializeInvoice(row: InvoiceRow) {
  return {
    id: row.id,
    currency_code: row.currency_code,
    customer_id: row.customer_id,
    amount_cents: row.amount_cents,
    status: row.status,
    legacy_tax_rate: row.legacy_tax_rate,
  };
}

export function parseCreateInvoice(body: Record<string, unknown>) {
  return {
    customer_id: body.customer_id,
    amount_cents: body.amount_cents,
    currency_code: body.currency_code,
    tax_jurisdiction: body.tax_jurisdiction,
  };
}
