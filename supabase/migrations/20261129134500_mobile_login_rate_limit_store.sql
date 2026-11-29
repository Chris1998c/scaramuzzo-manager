DROP FUNCTION IF EXISTS public.reserve_mobile_login_rate_limit(text);
DROP FUNCTION IF EXISTS public.finalize_mobile_login_rate_limit(text, uuid, boolean);
DROP FUNCTION IF EXISTS public.check_mobile_login_rate_limit(text);
DROP FUNCTION IF EXISTS public.reset_mobile_login_rate_limit(text);
DROP TABLE IF EXISTS public.mobile_login_rate_limits;

CREATE TABLE public.mobile_login_rate_limits (
  reservation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'failed', 'succeeded')),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  finalized_at timestamptz NULL,
  cleared_at timestamptz NULL
);

CREATE INDEX mobile_login_rate_limits_key_idx
  ON public.mobile_login_rate_limits (key, reserved_at);

CREATE INDEX mobile_login_rate_limits_active_idx
  ON public.mobile_login_rate_limits (key, status, expires_at, cleared_at);

COMMENT ON TABLE public.mobile_login_rate_limits IS
  'Shared backend-only mobile login rate limit store. One row per reserved attempt.';

REVOKE ALL ON public.mobile_login_rate_limits FROM PUBLIC;
REVOKE ALL ON public.mobile_login_rate_limits FROM anon;
REVOKE ALL ON public.mobile_login_rate_limits FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.mobile_login_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.reserve_mobile_login_rate_limit(
  p_key text
) RETURNS TABLE (
  allowed boolean,
  retry_after_sec integer,
  reservation_id uuid
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_window interval := interval '15 minutes';
  v_reservation_ttl interval := interval '2 minutes';
  v_retry integer;
  v_reservation_id uuid;
BEGIN
  IF p_key IS NULL OR btrim(p_key) = '' THEN
    RAISE EXCEPTION 'reserve_mobile_login_rate_limit: p_key mancante';
  END IF;

  PERFORM pg_advisory_xact_lock(70291, hashtext(p_key));

  DELETE FROM public.mobile_login_rate_limits
  WHERE key = p_key
    AND (
      (status = 'pending' AND expires_at <= v_now)
      OR (status = 'succeeded' AND reserved_at < v_now - v_window)
      OR (status = 'failed' AND reserved_at < v_now - v_window)
    );

  WITH active_slots AS (
    SELECT
      CASE
        WHEN status = 'pending' THEN expires_at
        ELSE reserved_at + v_window
      END AS released_at
    FROM public.mobile_login_rate_limits
    WHERE key = p_key
      AND (
        (status = 'pending' AND expires_at > v_now)
        OR (status = 'failed' AND cleared_at IS NULL AND reserved_at >= v_now - v_window)
      )
  ),
  agg AS (
    SELECT
      count(*)::integer AS slot_count,
      min(released_at) AS next_release
    FROM active_slots
  )
  SELECT
    CASE
      WHEN slot_count >= 5
        THEN greatest(1, ceil(extract(epoch FROM (next_release - v_now)))::integer)
      ELSE NULL
    END
  INTO v_retry
  FROM agg;

  IF v_retry IS NOT NULL THEN
    RETURN QUERY SELECT false, v_retry, NULL::uuid;
    RETURN;
  END IF;

  INSERT INTO public.mobile_login_rate_limits (
    key,
    status,
    reserved_at,
    expires_at
  ) VALUES (
    p_key,
    'pending',
    v_now,
    v_now + v_reservation_ttl
  )
  RETURNING public.mobile_login_rate_limits.reservation_id
  INTO v_reservation_id;

  RETURN QUERY SELECT true, NULL::integer, v_reservation_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_mobile_login_rate_limit(
  p_key text,
  p_reservation_id uuid,
  p_success boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_reserved_at timestamptz;
  v_status text;
BEGIN
  IF p_key IS NULL OR btrim(p_key) = '' OR p_reservation_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(70291, hashtext(p_key));

  SELECT reserved_at, status
  INTO v_reserved_at, v_status
  FROM public.mobile_login_rate_limits
  WHERE reservation_id = p_reservation_id
    AND key = p_key
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_status <> 'pending' THEN
    RETURN;
  END IF;

  IF p_success THEN
    UPDATE public.mobile_login_rate_limits
    SET status = 'succeeded',
        finalized_at = v_now,
        expires_at = v_now
    WHERE reservation_id = p_reservation_id;

    UPDATE public.mobile_login_rate_limits
    SET cleared_at = v_now
    WHERE key = p_key
      AND status = 'failed'
      AND cleared_at IS NULL
      AND finalized_at IS NOT NULL
      AND finalized_at < v_reserved_at;
  ELSE
    UPDATE public.mobile_login_rate_limits
    SET status = 'failed',
        finalized_at = v_now
    WHERE reservation_id = p_reservation_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_mobile_login_rate_limit(
  p_key text
) RETURNS TABLE (
  allowed boolean,
  retry_after_sec integer
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_window interval := interval '15 minutes';
BEGIN
  IF p_key IS NULL OR btrim(p_key) = '' THEN
    RETURN QUERY SELECT true, NULL::integer;
    RETURN;
  END IF;

  WITH active_slots AS (
    SELECT
      CASE
        WHEN status = 'pending' THEN expires_at
        ELSE reserved_at + v_window
      END AS released_at
    FROM public.mobile_login_rate_limits
    WHERE key = p_key
      AND (
        (status = 'pending' AND expires_at > v_now)
        OR (status = 'failed' AND cleared_at IS NULL AND reserved_at >= v_now - v_window)
      )
  ),
  agg AS (
    SELECT
      count(*)::integer AS slot_count,
      min(released_at) AS next_release
    FROM active_slots
  )
  SELECT
    CASE
      WHEN slot_count >= 5 THEN false
      ELSE true
    END,
    CASE
      WHEN slot_count >= 5
        THEN greatest(1, ceil(extract(epoch FROM (next_release - v_now)))::integer)
      ELSE NULL
    END
  INTO allowed, retry_after_sec
  FROM agg;

  IF allowed IS NULL THEN
    RETURN QUERY SELECT true, NULL::integer;
    RETURN;
  END IF;

  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_mobile_login_rate_limit(
  p_key text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF p_key IS NULL OR btrim(p_key) = '' THEN
    DELETE FROM public.mobile_login_rate_limits WHERE reservation_id IS NOT NULL;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(70291, hashtext(p_key));

  DELETE FROM public.mobile_login_rate_limits
  WHERE key = p_key;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_mobile_login_rate_limit(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reserve_mobile_login_rate_limit(text) FROM anon;
REVOKE ALL ON FUNCTION public.reserve_mobile_login_rate_limit(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_mobile_login_rate_limit(text) TO service_role;

REVOKE ALL ON FUNCTION public.finalize_mobile_login_rate_limit(text, uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finalize_mobile_login_rate_limit(text, uuid, boolean) FROM anon;
REVOKE ALL ON FUNCTION public.finalize_mobile_login_rate_limit(text, uuid, boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_mobile_login_rate_limit(text, uuid, boolean) TO service_role;

REVOKE ALL ON FUNCTION public.check_mobile_login_rate_limit(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_mobile_login_rate_limit(text) FROM anon;
REVOKE ALL ON FUNCTION public.check_mobile_login_rate_limit(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.check_mobile_login_rate_limit(text) TO service_role;

REVOKE ALL ON FUNCTION public.reset_mobile_login_rate_limit(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reset_mobile_login_rate_limit(text) FROM anon;
REVOKE ALL ON FUNCTION public.reset_mobile_login_rate_limit(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.reset_mobile_login_rate_limit(text) TO service_role;
