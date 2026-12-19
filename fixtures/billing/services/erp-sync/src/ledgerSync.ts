// ERP Sync worker posting settled invoices to general ledger
export async function syncInvoiceToLedger(invoiceId: string) {
  const res = await fetch(`/v2/invoices/${invoiceId}`, { method: "GET" });
  const data = await res.json();
  const { currency_code, amount_cents, status } = data;
  if (status !== "open" && status !== "paid" && status !== "void") {
    throw new Error(`Unexpected invoice status: ${status}`);
  }
  return {
    isoCurrency: currency_code.toUpperCase(),
    minorUnits: amount_cents,
  };
}
