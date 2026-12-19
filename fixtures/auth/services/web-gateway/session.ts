export async function refreshWebCookie(sessionId: string) {
  const res = await fetch("/v1/sessions/refresh", {
    method: "POST",
    body: JSON.stringify({ session_id: sessionId }),
  });
  const body = await res.json();
  return { token: body.access_token, legacy: body.legacy_refresh_token };
}
