"""Finance monthly reporting export job."""
import httpx


def export_invoice_row(client: httpx.Client, invoice_id: str) -> dict:
    response = client.get(f"/v2/invoices/{invoice_id}")
    inv = response.json()
    return {
        "ccy": inv["currency_code"],
        "amount": inv["amount_cents"],
        "legacy_tax": inv["legacy_tax_rate"],
    }
