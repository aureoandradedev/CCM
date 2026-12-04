-- ============================================================================
-- 0086: Pacote A — Nonpayment cleanup
-- ============================================================================
-- When an order is cancelled by check_payment_deadlines (0083) or by
-- flag_orders_for_reconciliation (0085), the SQL cron only sets order_status
-- and payment_status. It does NOT release stock, credit, or cancel POs
-- because those require backend calls (Cielo void, etc.).
--
-- This migration adds a cron job that flags recently-cancelled orders
-- for backend cleanup. The backend processes these outbox events to:
--   1. Release CCM stock reservations
--   2. Release credit from the ledger
--   3. Void card authorization (if applicable)
--   4. Cancel pending POs and supplier requests
--
-- Pattern: SQL identifies → outbox → backend cleanup (same as reconciliation)
-- Depends on: 0083, 0084, 0085
-- Gate: ccm_payment_cycle_v2_enabled
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. RPC: flag_nonpayment_cleanup (pg_cron-driven)
-- ============================================================================
-- Finds orders cancelled by deadline/cutoff that haven't been cleaned up.
-- Uses order_events to track cleanup state.

CREATE OR REPLACE FUNCTION public.flag_nonpayment_cleanup()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_flagged int := 0;
  v_rec record;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  -- Find orders cancelled by payment deadline or cutoff
  -- that have NOT been cleaned up yet (no 'nonpayment_cleanup_done' event)
  FOR v_rec IN
    SELECT DISTINCT o.id, o.payment_status, o.cielo_payment_id, o.card_authorized_at
    FROM orders o
    INNER JOIN order_events e ON e.order_id = o.id
      AND e.type IN ('payment_deadline_expired', 'cutoff_no_payment', 'reconciliation_not_paid_cancelled')
    WHERE o.order_status = 'cancelado'
      AND NOT EXISTS (
        SELECT 1 FROM order_events e2
        WHERE e2.order_id = o.id
          AND e2.type = 'nonpayment_cleanup_done'
      )
      AND NOT EXISTS (
        SELECT 1 FROM order_notification_outbox ob
        WHERE ob.order_id = o.id
          AND ob.event_type = 'nonpayment_cleanup'
          AND ob.status = 'pending'
      )
    ORDER BY o.updated_at ASC
    LIMIT 20
  LOOP
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      v_rec.id,
      'nonpayment_cleanup',
      'system',
      'cleanup',
      jsonb_build_object(
        'payment_status', v_rec.payment_status,
        'has_cielo_payment', v_rec.cielo_payment_id IS NOT NULL,
        'was_authorized', v_rec.card_authorized_at IS NOT NULL
      ),
      'cleanup:' || v_rec.id || ':' || date_trunc('hour', now())::text
    )
    ON CONFLICT (idempotency_key) DO NOTHING;

    IF FOUND THEN
      v_flagged := v_flagged + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'flagged', v_flagged);
END;
$$;

-- ============================================================================
-- 2. RPC: mark_nonpayment_cleanup_done — called by backend after cleanup
-- ============================================================================

CREATE OR REPLACE FUNCTION public.mark_nonpayment_cleanup_done(
  p_order_id uuid,
  p_detail jsonb DEFAULT '{}'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO order_events (order_id, type, data)
  VALUES (p_order_id, 'nonpayment_cleanup_done', p_detail)
  ON CONFLICT DO NOTHING;

  RETURN jsonb_build_object('ok', true);
END;
$$;

-- ============================================================================
-- 3. Permissions
-- ============================================================================

REVOKE ALL ON FUNCTION public.flag_nonpayment_cleanup() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.mark_nonpayment_cleanup_done(uuid, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.flag_nonpayment_cleanup() TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_nonpayment_cleanup_done(uuid, jsonb) TO service_role;

-- ============================================================================
-- 4. pg_cron job: flag nonpayment cleanup (every 2 minutes)
-- ============================================================================

SELECT cron.schedule(
  'flag-nonpayment-cleanup',
  '*/2 * * * *',
  $$SELECT public.flag_nonpayment_cleanup()$$
);

COMMIT;
