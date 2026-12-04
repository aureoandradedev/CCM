-- ============================================================================
-- 0090: Pacote A — Fix config value reads (text column, not jsonb)
-- ============================================================================
-- BUG: ccm_configs.value column is `text` in the DB, but 4 Pacote A RPCs
-- use `value #>> '{}'` which is a jsonb-only operator. This causes:
--   ERROR: operator does not exist: text #>> unknown
-- at runtime when the flag is ON and the functions read config values.
--
-- Affected RPCs:
--   open_payment_window         (0081, line 376)
--   check_payment_deadlines     (0083, line 360)
--   check_stale_card_authorizations (0084, line 533)
--   flag_orders_for_reconciliation  (0085, line 44)
--
-- Fix: replace `(value #>> '{}')::int` with `value::int` (text→int cast).
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Fix open_payment_window (0081)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.open_payment_window(
  p_order_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_cutoff timestamptz;
  v_window int;
  v_deadline timestamptz;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  SELECT id, payment_deadline_at, shipping_cutoff_at, order_status
  INTO v_order
  FROM orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF v_order IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.payment_deadline_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'already_set',
      'payment_deadline_at', v_order.payment_deadline_at);
  END IF;

  v_cutoff := v_order.shipping_cutoff_at;
  IF v_cutoff IS NULL THEN
    v_cutoff := resolve_shipping_cutoff(p_order_id);
    UPDATE orders SET shipping_cutoff_at = v_cutoff WHERE id = p_order_id;
  END IF;

  v_window := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'customer_payment_window_minutes' AND scope = 'global'),
    40
  );

  v_deadline := LEAST(now() + (v_window || ' minutes')::interval, v_cutoff);

  UPDATE orders
  SET payment_deadline_at = v_deadline
  WHERE id = p_order_id;

  INSERT INTO order_events (order_id, type, data)
  VALUES (p_order_id, 'payment_window_opened', jsonb_build_object(
    'deadline', v_deadline,
    'cutoff', v_cutoff,
    'window_minutes', v_window
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'payment_deadline_at', v_deadline,
    'shipping_cutoff_at', v_cutoff,
    'window_minutes', v_window
  );
END;
$$;

-- ============================================================================
-- 2. Fix check_payment_deadlines (0083)
-- ============================================================================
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
    (SELECT value::int FROM ccm_configs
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
    SELECT EXISTS (
      SELECT 1 FROM payment_attempts
      WHERE order_id = v_rec.id
        AND status = 'active'
        AND result IS NULL
    ) INTO v_has_processing;

    v_effective_deadline := v_rec.payment_deadline_at;
    IF v_has_processing THEN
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

    IF v_rec.shipping_cutoff_at IS NOT NULL
       AND v_effective_deadline > v_rec.shipping_cutoff_at + (v_grace || ' minutes')::interval
    THEN
      v_effective_deadline := v_rec.shipping_cutoff_at + (v_grace || ' minutes')::interval;
    END IF;

    IF now() >= v_effective_deadline THEN
      UPDATE payment_attempts
      SET status = 'expired', result = 'expired', updated_at = now()
      WHERE order_id = v_rec.id AND status = 'active';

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

-- ============================================================================
-- 3. Fix check_stale_card_authorizations (0084)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.check_stale_card_authorizations()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_max_age_hours int;
  v_voided int := 0;
  v_rec record;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  v_max_age_hours := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'card_auth_max_age_hours' AND scope = 'global'),
    96
  );

  FOR v_rec IN
    SELECT id, card_authorized_at, cielo_payment_id,
           COALESCE(card_amount_centavos, total_centavos) as amount
    FROM orders
    WHERE payment_status = 'autorizado'
      AND card_authorized_at IS NOT NULL
      AND card_authorized_at < now() - (v_max_age_hours || ' hours')::interval
    ORDER BY card_authorized_at ASC
    LIMIT 20
  LOOP
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      v_rec.id,
      'void_card_stale',
      'system',
      'backend',
      jsonb_build_object(
        'cielo_payment_id', v_rec.cielo_payment_id,
        'amount_centavos', v_rec.amount,
        'authorized_at', v_rec.card_authorized_at,
        'max_age_hours', v_max_age_hours
      ),
      v_rec.id || ':void_card_stale'
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    v_voided := v_voided + 1;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'enqueued', v_voided);
END;
$$;

-- ============================================================================
-- 4. Fix flag_orders_for_reconciliation (0085)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.flag_orders_for_reconciliation()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_flagged_ambiguous int := 0;
  v_flagged_cutoff_pix int := 0;
  v_cancelled_cutoff int := 0;
  v_rec record;
  v_grace int;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  v_grace := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'payment_processing_grace_minutes' AND scope = 'global'),
    2
  );

  -- (a) Ambiguous payments: needs_payment_review + has cielo_payment_id
  FOR v_rec IN
    SELECT id, cielo_payment_id, payment_method, payment_lock
    FROM orders
    WHERE needs_payment_review = true
      AND cielo_payment_id IS NOT NULL
      AND payment_status IN ('pendente', 'autorizado')
      AND order_status NOT IN ('cancelado', 'pagos', 'arquivados')
    ORDER BY updated_at ASC
    LIMIT 20
  LOOP
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      v_rec.id,
      'reconcile_payment',
      'system',
      'reconciliation',
      jsonb_build_object(
        'cielo_payment_id', v_rec.cielo_payment_id,
        'payment_method', v_rec.payment_method,
        'reason', 'ambiguous_payment'
      ),
      'reconcile:' || v_rec.id || ':' || date_trunc('hour', now())::text
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    IF FOUND THEN
      v_flagged_ambiguous := v_flagged_ambiguous + 1;
    END IF;
  END LOOP;

  -- (b) Pix at/past shipping cutoff with cielo_payment_id
  FOR v_rec IN
    SELECT id, cielo_payment_id, shipping_cutoff_at
    FROM orders
    WHERE shipping_cutoff_at IS NOT NULL
      AND shipping_cutoff_at <= now() + (v_grace || ' minutes')::interval
      AND payment_status = 'pendente'
      AND payment_method = 'pix'
      AND cielo_payment_id IS NOT NULL
      AND order_status = 'aguardando-pagamento'
    ORDER BY shipping_cutoff_at ASC
    LIMIT 20
  LOOP
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      v_rec.id,
      'cutoff_pix_check',
      'system',
      'reconciliation',
      jsonb_build_object(
        'cielo_payment_id', v_rec.cielo_payment_id,
        'shipping_cutoff_at', v_rec.shipping_cutoff_at,
        'grace_minutes', v_grace
      ),
      'cutoff_pix:' || v_rec.id || ':' || date_trunc('hour', now())::text
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    IF FOUND THEN
      v_flagged_cutoff_pix := v_flagged_cutoff_pix + 1;
    END IF;
  END LOOP;

  -- (c) Orders at/past cutoff with no Cielo payment at all
  FOR v_rec IN
    SELECT id, shipping_cutoff_at
    FROM orders
    WHERE shipping_cutoff_at IS NOT NULL
      AND shipping_cutoff_at + (v_grace || ' minutes')::interval <= now()
      AND payment_status = 'pendente'
      AND cielo_payment_id IS NULL
      AND order_status = 'aguardando-pagamento'
    ORDER BY shipping_cutoff_at ASC
    LIMIT 20
  LOOP
    UPDATE payment_attempts
    SET status = 'expired', result = 'expired', updated_at = now()
    WHERE order_id = v_rec.id AND status = 'active';

    UPDATE orders
    SET order_status = 'cancelado',
        payment_status = 'expirado',
        updated_at = now()
    WHERE id = v_rec.id
      AND order_status = 'aguardando-pagamento';

    IF FOUND THEN
      INSERT INTO order_events (order_id, type, data)
      VALUES (v_rec.id, 'cutoff_no_payment', jsonb_build_object(
        'shipping_cutoff_at', v_rec.shipping_cutoff_at,
        'grace_minutes', v_grace,
        'reason', 'no_payment_at_cutoff'
      ));
      v_cancelled_cutoff := v_cancelled_cutoff + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'flagged_ambiguous', v_flagged_ambiguous,
    'flagged_cutoff_pix', v_flagged_cutoff_pix,
    'cancelled_cutoff', v_cancelled_cutoff
  );
END;
$$;

COMMIT;
