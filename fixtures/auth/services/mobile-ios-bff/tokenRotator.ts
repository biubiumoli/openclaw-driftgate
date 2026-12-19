export async function rotateIosToken(sessionId: string) {
  const res = await fetch("/v1/sessions/refresh", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId }),
  });
  const { legacy_refresh_token, access_token } = await res.json();
  return `${access_token}:${legacy_refresh_token}`;
}
