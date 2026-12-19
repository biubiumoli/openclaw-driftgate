export function serializeSession(row: { access_token: string; legacy_refresh_token: string; token_scope: string }) {
  const { access_token, legacy_refresh_token, token_scope } = row;
  return { access_token, legacy_refresh_token, token_scope };
}
export function parseRefresh(body: { session_id: string; device_fingerprint?: string }) {
  const { session_id, device_fingerprint } = body;
  return { session_id, device_fingerprint };
}
