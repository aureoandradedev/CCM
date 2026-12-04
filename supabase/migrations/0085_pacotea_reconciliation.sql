-- ============================================================================
-- 0085: Pacote A — Payment Reconciliation
-- ============================================================================
-- Implements Decisão 10 (fechamento / active bank query at shipping cutoff)
-- and ambiguous payment recovery.
--
-- Pattern: SQL identifies orders → writes to outbox → backend queries Cielo
-- (same pattern as card lifecycle in 0084).
--
-- Depends on: 0081 (payment cycle V2 flag), 0083 (payment attempts),
--             0084 (card authorize-only, outbox)
-- Gate: ccm_payment_cycle_v2_enabled
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. RPC: flag_orders_for_reconciliation (pg_cron-driven)
-- ============================================================================
-- Identifies orders needing external gateway queries and writes to outbox.
-- Three categories:
--   (a) Ambiguous payments (needs_payment_review + cielo_payment_id) → reconcile_payment
--   (b) Pix at/past cutoff still pendente with cielo_payment_id → cutoff_pix_check
--   (c) Orders at/past cutoff with no payment → cancel directly (no Cielo needed)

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
    (SELECT (value #>> '{}')::int FROM ccm_configs
     WHERE key = 'payment_processing_grace_minutes' AND scope = 'global'),
    2
  );

  -- (a) Ambiguous payments: needs_payment_review + has cielo_payment_id → query Cielo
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

  -- (b) Pix at/past shipping cutoff with cielo_payment_id → query bank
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

  -- (c) Orders at/past cutoff with no Cielo payment at all → cancel directly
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
    -- Cancel all active attempts first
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

-- ============================================================================
-- 2. RPC: resolve_reconciliation — called by backend after Cielo query
-- ============================================================================
-- System-driven: backend queried Cielo, now records the result.

CREATE OR REPLACE FUNCTION public.resolve_reconciliation(
  p_order_id uuid,
  p_cielo_status int,
  p_resolution text,  -- 'paid', 'not_paid', 'processing'
  p_detail jsonb DEFAULT '{}'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  SELECT * INTO v_order
  FROM orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF p_resolution = 'paid' THEN
    -- Gateway confirmed payment
    UPDATE orders
    SET payment_status = 'pago',
        paid_at = COALESCE(paid_at, now()),
        needs_payment_review = false,
        updated_at = now()
    WHERE id = p_order_id;

    -- Promote to em-separacao if still aguardando-pagamento
    IF v_order.order_status = 'aguardando-pagamento' THEN
      UPDATE orders
      SET order_status = 'em-separacao'
      WHERE id = p_order_id AND order_status = 'aguardando-pagamento';
    END IF;

    INSERT INTO order_events (order_id, type, data)
    VALUES (p_order_id, 'reconciliation_paid', jsonb_build_object(
      'cielo_status', p_cielo_status,
      'detail', p_detail,
      'source', 'auto_reconciliation'
    ));

    -- Complete any active payment attempts
    UPDATE payment_attempts
    SET status = 'completed', result = 'approved', updated_at = now()
    WHERE order_id = p_order_id AND status = 'active';

    RETURN jsonb_build_object('ok', true, 'resolution', 'paid');

  ELSIF p_resolution = 'not_paid' THEN
    -- Gateway says not paid — check if past deadline/cutoff
    IF v_order.shipping_cutoff_at IS NOT NULL AND now() > v_order.shipping_cutoff_at THEN
      -- Past cutoff: cancel
      UPDATE orders
      SET order_status = 'cancelado',
          payment_status = 'expirado',
          needs_payment_review = false,
          updated_at = now()
      WHERE id = p_order_id
        AND order_status IN ('aguardando-pagamento', 'aguardando-confirmacao');

      UPDATE payment_attempts
      SET status = 'expired', result = 'expired', updated_at = now()
      WHERE order_id = p_order_id AND status = 'active';

      INSERT INTO order_events (order_id, type, data)
      VALUES (p_order_id, 'reconciliation_not_paid_cancelled', jsonb_build_object(
        'cielo_status', p_cielo_status,
        'reason', 'past_cutoff',
        'detail', p_detail
      ));

      RETURN jsonb_build_object('ok', true, 'resolution', 'cancelled');
    ELSE
      -- Not past cutoff: clear review flag, let normal deadline handle it
      UPDATE orders
      SET needs_payment_review = false,
          updated_at = now()
      WHERE id = p_order_id;

      INSERT INTO order_events (order_id, type, data)
      VALUES (p_order_id, 'reconciliation_not_paid_cleared', jsonb_build_object(
        'cielo_status', p_cielo_status,
        'detail', p_detail,
        'note', 'cleared_review_flag_payment_still_pending'
      ));

      RETURN jsonb_build_object('ok', true, 'resolution', 'cleared');
    END IF;

  ELSIF p_resolution = 'processing' THEN
    -- Still processing — keep review flag, will check again next cycle
    INSERT INTO order_events (order_id, type, data)
    VALUES (p_order_id, 'reconciliation_still_processing', jsonb_build_object(
      'cielo_status', p_cielo_status,
      'detail', p_detail
    ));

    RETURN jsonb_build_object('ok', true, 'resolution', 'still_processing');

  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_resolution');
  END IF;
END;
$$;

-- ============================================================================
-- 3. RPC: resolve_payment_review — admin manual resolution
-- ============================================================================

CREATE OR REPLACE FUNCTION public.resolve_payment_review(
  p_order_id uuid,
  p_resolution text,  -- 'confirm_paid', 'confirm_not_paid', 'void_authorized'
  p_reason text DEFAULT NULL,
  p_actor_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  SELECT * INTO v_order
  FROM orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF NOT v_order.needs_payment_review THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_in_review');
  END IF;

  IF p_resolution = 'confirm_paid' THEN
    UPDATE orders
    SET payment_status = 'pago',
        paid_at = COALESCE(paid_at, now()),
        needs_payment_review = false,
        updated_at = now()
    WHERE id = p_order_id;

    IF v_order.order_status = 'aguardando-pagamento' THEN
      UPDATE orders
      SET order_status = 'em-separacao'
      WHERE id = p_order_id AND order_status = 'aguardando-pagamento';
    END IF;

    UPDATE payment_attempts
    SET status = 'completed', result = 'approved', updated_at = now()
    WHERE order_id = p_order_id AND status = 'active';

    INSERT INTO order_events (order_id, type, data)
    VALUES (p_order_id, 'payment_review_confirm_paid', jsonb_build_object(
      'actor_id', p_actor_id,
      'reason', COALESCE(p_reason, 'admin_confirmed'),
      'previous_payment_status', v_order.payment_status
    ));

    RETURN jsonb_build_object('ok', true, 'resolution', 'confirmed_paid');

  ELSIF p_resolution = 'confirm_not_paid' THEN
    UPDATE orders
    SET order_status = 'cancelado',
        payment_status = CASE
          WHEN v_order.payment_status = 'pendente' THEN 'negado'
          ELSE v_order.payment_status
        END,
        needs_payment_review = false,
        updated_at = now()
    WHERE id = p_order_id;

    UPDATE payment_attempts
    SET status = 'expired', result = 'denied', updated_at = now()
    WHERE order_id = p_order_id AND status = 'active';

    INSERT INTO order_events (order_id, type, data)
    VALUES (p_order_id, 'payment_review_confirm_not_paid', jsonb_build_object(
      'actor_id', p_actor_id,
      'reason', COALESCE(p_reason, 'admin_denied'),
      'previous_payment_status', v_order.payment_status,
      'previous_order_status', v_order.order_status
    ));

    RETURN jsonb_build_object('ok', true, 'resolution', 'confirmed_not_paid');

  ELSIF p_resolution = 'void_authorized' THEN
    IF v_order.payment_status <> 'autorizado' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'not_authorized');
    END IF;

    -- Write to outbox for backend to call Cielo void
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      p_order_id,
      'void_card_ready',
      'system',
      'admin_review',
      jsonb_build_object(
        'reason', COALESCE(p_reason, 'admin_void'),
        'actor_id', p_actor_id
      ),
      'admin_void:' || p_order_id || ':' || now()::text
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    UPDATE orders
    SET needs_payment_review = false,
        updated_at = now()
    WHERE id = p_order_id;

    INSERT INTO order_events (order_id, type, data)
    VALUES (p_order_id, 'payment_review_void_requested', jsonb_build_object(
      'actor_id', p_actor_id,
      'reason', COALESCE(p_reason, 'admin_void')
    ));

    RETURN jsonb_build_object('ok', true, 'resolution', 'void_requested');

  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_resolution');
  END IF;
END;
$$;

-- ============================================================================
-- 4. RPC: get_payment_review_queue — admin view of orders needing review
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_payment_review_queue()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_items jsonb;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'items', '[]'::jsonb);
  END IF;

  SELECT COALESCE(jsonb_agg(row_to_json(r)), '[]'::jsonb) INTO v_items
  FROM (
    SELECT
      o.id,
      o.code,
      o.order_status,
      o.payment_status,
      o.payment_method,
      o.total_centavos,
      o.cielo_payment_id,
      o.payment_deadline_at,
      o.shipping_cutoff_at,
      o.card_authorized_at,
      o.created_at,
      o.updated_at,
      o.payment_lock->>'state' AS lock_state,
      o.customer->>'name' AS customer_name,
      o.customer->>'phone' AS customer_phone,
      (SELECT jsonb_agg(jsonb_build_object(
        'type', e.type, 'data', e.data, 'created_at', e.created_at
      ) ORDER BY e.created_at DESC)
       FROM order_events e
       WHERE e.order_id = o.id
         AND e.type LIKE 'reconcil%'
       LIMIT 5
      ) AS reconciliation_events
    FROM orders o
    WHERE o.needs_payment_review = true
      AND o.order_status NOT IN ('cancelado', 'pagos', 'arquivados')
    ORDER BY
      CASE WHEN o.shipping_cutoff_at IS NOT NULL AND o.shipping_cutoff_at <= now() THEN 0 ELSE 1 END,
      o.updated_at ASC
    LIMIT 50
  ) r;

  RETURN jsonb_build_object('ok', true, 'items', v_items);
END;
$$;

-- ============================================================================
-- 5. Permissions
-- ============================================================================

REVOKE ALL ON FUNCTION public.flag_orders_for_reconciliation() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_reconciliation(uuid, int, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_payment_review(uuid, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_payment_review_queue() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.flag_orders_for_reconciliation() TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_reconciliation(uuid, int, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_payment_review(uuid, text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_review_queue() TO service_role;

-- ============================================================================
-- 6. pg_cron job: flag orders for reconciliation (every 2 minutes)
-- ============================================================================
-- Less frequent than payment deadlines (every minute) since reconciliation
-- is not as time-critical.

SELECT cron.schedule(
  'flag-reconciliation',
  '*/2 * * * *',
  $$SELECT public.flag_orders_for_reconciliation()$$
);

COMMIT;
