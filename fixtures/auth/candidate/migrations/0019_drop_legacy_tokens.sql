ALTER TABLE public.user_sessions
  DROP COLUMN legacy_refresh_token,
  ADD COLUMN device_fingerprint VARCHAR(64) NOT NULL;
