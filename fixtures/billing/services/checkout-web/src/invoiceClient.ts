// Checkout Web frontend client calling Billing Platform API
export async function submitCheckoutInvoice(customerId: string, totalCents: number) {
  const res = await fetch("/v2/invoices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      customer_id: customerId,
      amount_cents: totalCents,
      currency_code: "USD",
    }),
  });
  const invoice = await res.json();
  return {
    label: `${invoice.currency_code} ${(invoice.amount_cents / 100).toFixed(2)}`,
    taxDisplay: `${(invoice.legacy_tax_rate * 100).toFixed(2)}%`,
  };
}
