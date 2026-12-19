"""Refunds worker validating invoice currency and legacy tax before issuing reversals."""
import requests


def fetch_refundable_invoice(base_url: str, invoice_id: str) -> dict:
    resp = requests.get(f"{base_url}/v2/invoices/{invoice_id}", timeout=5)
    payload = resp.json()
    return {
        "currency": payload["currency_code"],
        "tax_rate": payload["legacy_tax_rate"],
    }
