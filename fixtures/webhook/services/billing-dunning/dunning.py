import requests


def post_dunning_alert(api_url: str) -> dict:
    evt = requests.get(f"{api_url}/v3/webhooks/events", timeout=5).json()
    return {"email": evt["customer_email"], "kind": evt["event_type"]}
