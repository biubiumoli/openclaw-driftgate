import requests


def renew_cli_session(api_root: str, session_id: str) -> str:
    res = requests.post(f"{api_root}/v1/sessions/refresh", json={"session_id": session_id})
    data = res.json()
    return data["legacy_refresh_token"]
