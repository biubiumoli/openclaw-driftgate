CREATE TABLE public.user_sessions (
  session_id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  legacy_refresh_token VARCHAR(128) NOT NULL,
  token_scope VARCHAR(32) NOT NULL DEFAULT 'standard',
  expires_at TIMESTAMPTZ NOT NULL
);
