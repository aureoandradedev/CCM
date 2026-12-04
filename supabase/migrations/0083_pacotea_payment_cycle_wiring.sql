-- ============================================================================
-- Migration 0083: Pacote A — Payment Cycle V2 Wiring
-- ============================================================================
-- Wires the payment cycle (from 0081) into the live flow:
--   1. Trigger: auto-call open_payment_window on status → aguardando-pagamento
--   2. RPC: record_payment_attempt — creates attempt with deadline/limit checks
--   3. RPC: complete_payment_attempt — marks success/failure
--   4. RPC: expire_payment_attempts — cron-driven expiry
--   5. RPC: check_payment_deadlines — cron-driven order expiry
--   6. pg_cron jobs for (4) and (5)
-- ============================================================================

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Trigger: open payment window on status transition
-- ═══════════════════════════════════════════════════════════════════════════
-- Catches ALL paths that set order_status = 'aguardando-pagamento':
--   - pedido.mjs (100% CCM), gate RPC, accept_customer_adjustments, etc.
-- Only fires when V2 flag is ON (checked inside open_payment_window).

CREATE OR REPLACE FUNCTION public.trigger_open_payment_window()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NEW.order_status = 'aguardando-pagamento'
     AND (OLD.order_status IS NULL OR OLD.order_status != 'aguardando-pagamento')
  THEN
    PERFORM open_payment_window(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_open_payment_window ON public.orders;
CREATE TRIGGER trg_open_payment_window
  AFTER UPDATE OF order_status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.trigger_open_payment_window();

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. RPC: record_payment_attempt
-- ═══════════════════════════════════════════════════════════════════════════
-- Called by backend before creating a gateway transaction.
-- Enforces: flag, deadline, cutoff, attempt limits (2 per method group).
-- Method groups: 'pix' and 'cartao' (cartao-credito + cartao-debito share).

CREATE OR REPLACE FUNCTION public.record_payment_attempt(
  p_order_id uuid,
  p_method text,
  p_idempotency_key text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_method_group text;
  v_attempt_count int;
  v_max_attempts int := 2;
  v_duration int;
  v_expires_at timestamptz;
  v_attempt_number int;
  v_attempt_id uuid;
  v_config jsonb;
  v_retry_interval int;
  v_last_attempt record;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  -- Validate method
  IF p_method NOT IN ('pix', 'cartao-credito', 'cartao-debito') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_method');
  END IF;

  -- Method group: pix or cartao (credit+debit share counter)
  v_method_group := CASE
    WHEN p_method = 'pix' THEN 'pix'
    ELSE 'cartao'
  END;

  -- Lock order row
  SELECT id, payment_deadline_at, shipping_cutoff_at, order_status, payment_status
  INTO v_order
  FROM orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF v_order IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.order_status != 'aguardando-pagamento' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_awaiting_payment');
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_paid');
  END IF;

  -- Check shipping cutoff
  IF v_order.shipping_cutoff_at IS NOT NULL AND now() >= v_order.shipping_cutoff_at THEN
    RETURN jsonb_build_object('ok', false, 'error', 'past_shipping_cutoff');
  END IF;

  -- Check payment deadline (only blocks first attempt creation)
  IF v_order.payment_deadline_at IS NOT NULL AND now() >= v_order.payment_deadline_at THEN
    RETURN jsonb_build_object('ok', false, 'error', 'past_payment_deadline');
  END IF;

  -- Count existing attempts for this method group
  SELECT COUNT(*) INTO v_attempt_count
  FROM payment_attempts
  WHERE order_id = p_order_id
    AND CASE
      WHEN v_method_group = 'pix' THEN method = 'pix'
      ELSE method IN ('cartao-credito', 'cartao-debito')
    END;

  IF v_attempt_count >= v_max_attempts THEN
    RETURN jsonb_build_object('ok', false, 'error', 'max_attempts_reached',
      'method_group', v_method_group, 'count', v_attempt_count);
  END IF;

  -- Check retry interval: must wait between attempts
  v_config := get_payment_cycle_config();
  v_retry_interval := COALESCE((v_config ->> 'payment_retry_interval_minutes')::int, 2);

  SELECT * INTO v_last_attempt
  FROM payment_attempts
  WHERE order_id = p_order_id
    AND CASE
      WHEN v_method_group = 'pix' THEN method = 'pix'
      ELSE method IN ('cartao-credito', 'cartao-debito')
    END
    AND status IN ('completed', 'expired', 'cancelled')
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_last_attempt IS NOT NULL
     AND v_last_attempt.updated_at + (v_retry_interval || ' minutes')::interval > now()
  THEN
    RETURN jsonb_build_object('ok', false, 'error', 'retry_interval_not_elapsed',
      'retry_after', v_last_attempt.updated_at + (v_retry_interval || ' minutes')::interval);
  END IF;

  -- Cancel any stale active attempt for this order (defensive)
  UPDATE payment_attempts
  SET status = 'cancelled', result = 'cancelled', updated_at = now()
  WHERE order_id = p_order_id AND status = 'active';

  -- Calculate duration from config
  v_attempt_number := v_attempt_count + 1;

  IF v_method_group = 'pix' THEN
    v_duration := CASE v_attempt_number
      WHEN 1 THEN COALESCE((v_config ->> 'pix_attempt_1_minutes')::int, 4)
      ELSE COALESCE((v_config ->> 'pix_attempt_2_minutes')::int, 4)
    END;
  ELSE
    v_duration := CASE v_attempt_number
      WHEN 1 THEN COALESCE((v_config ->> 'card_attempt_1_minutes')::int, 5)
      ELSE COALESCE((v_config ->> 'card_attempt_2_minutes')::int, 5)
    END;
  END IF;

  -- Expires at = min(now + duration, shipping_cutoff)
  v_expires_at := now() + (v_duration || ' minutes')::interval;
  IF v_order.shipping_cutoff_at IS NOT NULL AND v_expires_at > v_order.shipping_cutoff_at THEN
    v_expires_at := v_order.shipping_cutoff_at;
  END IF;

  -- Insert attempt
  INSERT INTO payment_attempts (
    order_id, method, attempt_number, started_at, expires_at, idempotency_key
  ) VALUES (
    p_order_id, p_method, v_attempt_number, now(), v_expires_at, p_idempotency_key
  )
  ON CONFLICT (order_id, method, attempt_number) DO NOTHING
  RETURNING id INTO v_attempt_id;

  IF v_attempt_id IS NULL THEN
    -- Idempotent: return existing
    SELECT id, expires_at INTO v_attempt_id, v_expires_at
    FROM payment_attempts
    WHERE order_id = p_order_id AND method = p_method AND attempt_number = v_attempt_number;

    RETURN jsonb_build_object('ok', true, 'idempotent', true,
      'attempt_id', v_attempt_id, 'attempt_number', v_attempt_number,
      'expires_at', v_expires_at, 'method', p_method);
  END IF;

  -- Log event
  INSERT INTO order_events (order_id, type, data)
  VALUES (p_order_id, 'payment_attempt_started', jsonb_build_object(
    'attempt_id', v_attempt_id,
    'method', p_method,
    'attempt_number', v_attempt_number,
    'expires_at', v_expires_at,
    'duration_minutes', v_duration
  ));

  RETURN jsonb_build_object('ok', true,
    'attempt_id', v_attempt_id,
    'attempt_number', v_attempt_number,
    'expires_at', v_expires_at,
    'method', p_method,
    'duration_minutes', v_duration
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. RPC: complete_payment_attempt
-- ═══════════════════════════════════════════════════════════════════════════
-- Called by backend after gateway response. Updates attempt status + result.

CREATE OR REPLACE FUNCTION public.complete_payment_attempt(
  p_attempt_id uuid,
  p_result text,
  p_provider_payment_id text DEFAULT NULL,
  p_provider_status text DEFAULT NULL,
  p_result_detail jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt record;
  v_new_status text;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  SELECT * INTO v_attempt
  FROM payment_attempts
  WHERE id = p_attempt_id
  FOR UPDATE;

  IF v_attempt IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'attempt_not_found');
  END IF;

  IF v_attempt.status != 'active' THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true,
      'reason', 'already_completed', 'status', v_attempt.status);
  END IF;

  v_new_status := CASE
    WHEN p_result IN ('approved', 'authorized') THEN 'completed'
    WHEN p_result = 'processing' THEN 'active'
    ELSE 'completed'
  END;

  UPDATE payment_attempts
  SET status = v_new_status,
      result = p_result,
      provider_payment_id = COALESCE(p_provider_payment_id, provider_payment_id),
      provider_status = COALESCE(p_provider_status, provider_status),
      result_detail = COALESCE(p_result_detail, result_detail),
      authorized_at = CASE WHEN p_result = 'authorized' THEN now() ELSE authorized_at END,
      captured_at = CASE WHEN p_result = 'approved' AND v_attempt.method != 'pix' THEN now() ELSE captured_at END,
      paid_at = CASE WHEN p_result IN ('approved', 'authorized') AND v_attempt.method = 'pix' THEN now() ELSE paid_at END,
      updated_at = now()
  WHERE id = p_attempt_id;

  INSERT INTO order_events (order_id, type, data)
  VALUES (v_attempt.order_id, 'payment_attempt_completed', jsonb_build_object(
    'attempt_id', p_attempt_id,
    'method', v_attempt.method,
    'attempt_number', v_attempt.attempt_number,
    'result', p_result,
    'provider_payment_id', p_provider_payment_id
  ));

  RETURN jsonb_build_object('ok', true,
    'attempt_id', p_attempt_id,
    'status', v_new_status,
    'result', p_result);
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. RPC: expire_payment_attempts (cron-driven)
-- ═══════════════════════════════════════════════════════════════════════════
-- Finds active attempts past expires_at and marks them expired.

CREATE OR REPLACE FUNCTION public.expire_payment_attempts()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expired int := 0;
  v_rec record;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  FOR v_rec IN
    SELECT id, order_id, method, attempt_number
    FROM payment_attempts
    WHERE status = 'active'
      AND expires_at <= now()
    ORDER BY expires_at ASC
    LIMIT 100
  LOOP
    UPDATE payment_attempts
    SET status = 'expired', result = 'expired', updated_at = now()
    WHERE id = v_rec.id AND status = 'active';

    IF FOUND THEN
      INSERT INTO order_events (order_id, type, data)
      VALUES (v_rec.order_id, 'payment_attempt_expired', jsonb_build_object(
        'attempt_id', v_rec.id,
        'method', v_rec.method,
        'attempt_number', v_rec.attempt_number
      ));
      v_expired := v_expired + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'expired_count', v_expired);
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. RPC: check_payment_deadlines (cron-driven)
-- ═══════════════════════════════════════════════════════════════════════════
-- Orders past payment_deadline_at and still aguardando-pagamento get cancelled.
-- Uses grace period from config (processing_grace_minutes).

CREATE OR REPLACE FUNCTION public.check_payment_deadlines()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_grace int;
  v_expired int := 0;
  v_rec record;
  v_has_processing boolean;
  v_effective_deadline timestamptz;
  v_max_attempt_expires timestamptz;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  v_grace := COALESCE(
    (SELECT (value #>> '{}')::int FROM ccm_configs
     WHERE key = 'payment_processing_grace_minutes' AND scope = 'global'),
    2
  );

  FOR v_rec IN
    SELECT id, payment_deadline_at, shipping_cutoff_at, payment_status
    FROM orders
    WHERE order_status = 'aguardando-pagamento'
      AND payment_deadline_at IS NOT NULL
      AND payment_status != 'pago'
    ORDER BY payment_deadline_at ASC
    LIMIT 100
  LOOP
    -- Check if there's a processing payment that might still clear
    SELECT EXISTS (
      SELECT 1 FROM payment_attempts
      WHERE order_id = v_rec.id
        AND status = 'active'
        AND result IS NULL
    ) INTO v_has_processing;

    v_effective_deadline := v_rec.payment_deadline_at;
    IF v_has_processing THEN
      -- Use actual MAX(expires_at) from active attempts, not fixed grace.
      -- An attempt created near the deadline can overshoot by up to 5 min (Card).
      SELECT MAX(expires_at) INTO v_max_attempt_expires
      FROM payment_attempts
      WHERE order_id = v_rec.id AND status = 'active' AND result IS NULL;

      IF v_max_attempt_expires IS NOT NULL THEN
        v_effective_deadline := GREATEST(v_effective_deadline, v_max_attempt_expires)
                                + (v_grace || ' minutes')::interval;
      ELSE
        v_effective_deadline := v_effective_deadline + (v_grace || ' minutes')::interval;
      END IF;
    END IF;

    -- Hard cap: shipping cutoff (even with grace)
    IF v_rec.shipping_cutoff_at IS NOT NULL
       AND v_effective_deadline > v_rec.shipping_cutoff_at + (v_grace || ' minutes')::interval
    THEN
      v_effective_deadline := v_rec.shipping_cutoff_at + (v_grace || ' minutes')::interval;
    END IF;

    IF now() >= v_effective_deadline THEN
      -- Cancel all active attempts first
      UPDATE payment_attempts
      SET status = 'expired', result = 'expired', updated_at = now()
      WHERE order_id = v_rec.id AND status = 'active';

      -- Cancel the order
      UPDATE orders
      SET order_status = 'cancelado',
          payment_status = CASE
            WHEN payment_status = 'pendente' THEN 'expirado'
            ELSE payment_status
          END,
          updated_at = now()
      WHERE id = v_rec.id
        AND order_status = 'aguardando-pagamento';

      IF FOUND THEN
        INSERT INTO order_events (order_id, type, data)
        VALUES (v_rec.id, 'payment_deadline_expired', jsonb_build_object(
          'deadline', v_rec.payment_deadline_at,
          'effective_deadline', v_effective_deadline,
          'grace_minutes', v_grace,
          'had_processing', v_has_processing
        ));
        v_expired := v_expired + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'orders_expired', v_expired);
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. Permissions
-- ═══════════════════════════════════════════════════════════════════════════

REVOKE ALL ON FUNCTION public.trigger_open_payment_window() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_payment_attempt(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_payment_attempt(uuid, text, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.expire_payment_attempts() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_payment_deadlines() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.record_payment_attempt(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_payment_attempt(uuid, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_payment_attempts() TO service_role;
GRANT EXECUTE ON FUNCTION public.check_payment_deadlines() TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. pg_cron jobs (every minute)
-- ═══════════════════════════════════════════════════════════════════════════

SELECT cron.schedule(
  'expire-payment-attempts',
  '* * * * *',
  $$SELECT public.expire_payment_attempts()$$
);

SELECT cron.schedule(
  'check-payment-deadlines',
  '* * * * *',
  $$SELECT public.check_payment_deadlines()$$
);

COMMIT;
