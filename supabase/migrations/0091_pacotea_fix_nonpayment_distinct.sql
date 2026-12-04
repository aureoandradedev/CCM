-- ============================================================================
-- 0091: Pacote A — Fix flag_nonpayment_cleanup DISTINCT + ORDER BY
-- ============================================================================
-- BUG: SELECT DISTINCT ... ORDER BY o.updated_at, but updated_at is not
-- in the select list → "for SELECT DISTINCT, ORDER BY expressions must
-- appear in select list"
-- Fix: add o.updated_at to the select list.
-- ============================================================================

BEGIN;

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

  FOR v_rec IN
    SELECT DISTINCT o.id, o.payment_status, o.cielo_payment_id, o.card_authorized_at, o.updated_at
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

-- Re-apply permissions
REVOKE ALL ON FUNCTION public.flag_nonpayment_cleanup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flag_nonpayment_cleanup() TO service_role;

COMMIT;
