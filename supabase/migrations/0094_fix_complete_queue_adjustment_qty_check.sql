-- ============================================================================
-- 0094: Fix complete_queue_adjustment — atomize source reservation qty update
-- ============================================================================
--
-- BUG: complete_queue_adjustment uses two separate UPDATEs to reduce the
-- source reservation's qty and then release it if qty dropped to 0:
--   UPDATE ... SET qty = qty - qty_accepted ...;
--   UPDATE ... SET status = 'released' WHERE ... AND qty <= 0;
--
-- When qty_accepted == original qty, the first UPDATE sets qty=0, which
-- violates CHECK (qty > 0) BEFORE the second UPDATE can run.
--
-- FIX: Merge into a single UPDATE that conditionally subtracts or releases:
--   - When qty > qty_accepted: subtract normally
--   - When qty <= qty_accepted: release the reservation, keep original qty
--
-- Depends on: 0092
-- ============================================================================

CREATE OR REPLACE FUNCTION public.complete_queue_adjustment(
  p_offer_id uuid,
  p_detail   jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_now            timestamptz := now();
  v_offer          record;
  v_queue          record;
  v_lock_ttl       int;
  v_lock_expires   timestamptz;
  v_new_res_id     uuid;
  v_cancelled_pa   int := 0;
BEGIN
  IF NOT is_ccm_released_stock_queue_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  SELECT * INTO v_offer FROM released_stock_offers
  WHERE id = p_offer_id FOR UPDATE;

  IF v_offer IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'offer_not_found');
  END IF;
  IF v_offer.status NOT IN ('accepted', 'adjustment_in_progress') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_status', 'current_status', v_offer.status);
  END IF;

  -- Race check: order might have been paid during adjustment
  PERFORM 1 FROM orders WHERE id = v_offer.order_id AND payment_status = 'pago' FOR UPDATE;
  IF FOUND THEN
    UPDATE released_stock_offers
    SET status = 'cancelled', adjustment_completed_at = v_now
    WHERE id = p_offer_id;

    UPDATE released_stock_queue
    SET qty_remaining = qty_remaining + COALESCE(v_offer.qty_accepted, v_offer.qty_offered)
    WHERE id = v_offer.queue_id;

    RETURN jsonb_build_object('ok', true, 'cancelled', true, 'reason', 'payment_wins');
  END IF;

  SELECT * INTO v_queue FROM released_stock_queue
  WHERE id = v_offer.queue_id FOR UPDATE;

  -- Create new stock reservation for the accepting customer
  v_lock_ttl := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'payment_lock_ttl_minutes' AND scope = 'global'), 15);
  v_lock_expires := v_now + (v_lock_ttl || ' minutes')::interval;

  INSERT INTO stock_reservations (
    order_id, order_item_id, master_product_id, qty,
    status, locked_at, lock_expires_at
  ) VALUES (
    v_offer.order_id, v_offer.order_item_id,
    v_queue.master_product_id, v_offer.qty_accepted,
    'payment_lock', v_now, v_lock_expires
  )
  RETURNING id INTO v_new_res_id;

  -- Reduce source queue_reserved reservation (atomic single UPDATE)
  -- When qty_accepted consumes all remaining qty: release instead of setting qty=0
  -- (CHECK (qty > 0) would reject qty=0)
  IF v_queue.source_reservation_id IS NOT NULL THEN
    UPDATE stock_reservations
    SET
      qty = CASE
        WHEN qty > v_offer.qty_accepted THEN qty - v_offer.qty_accepted
        ELSE qty
      END,
      status = CASE
        WHEN qty <= v_offer.qty_accepted THEN 'released'
        ELSE status
      END,
      released_at = CASE
        WHEN qty <= v_offer.qty_accepted THEN v_now
        ELSE released_at
      END
    WHERE id = v_queue.source_reservation_id
      AND status = 'queue_reserved';
  END IF;

  -- Cancel active payment_attempts (Correção 2: preserve, don't delete)
  UPDATE payment_attempts
  SET status = 'cancelled', result = 'cancelled', updated_at = v_now
  WHERE order_id = v_offer.order_id AND status = 'active';
  GET DIAGNOSTICS v_cancelled_pa = ROW_COUNT;

  -- Reset payment deadline so open_payment_window can set a new one
  UPDATE orders
  SET payment_deadline_at = NULL
  WHERE id = v_offer.order_id;

  -- Mark offer completed
  UPDATE released_stock_offers
  SET status = 'completed', adjustment_completed_at = v_now
  WHERE id = p_offer_id;

  INSERT INTO order_events (order_id, type, data)
  VALUES (v_offer.order_id, 'queue_adjustment_completed', jsonb_build_object(
    'offer_id', p_offer_id,
    'qty_accepted', v_offer.qty_accepted,
    'new_reservation_id', v_new_res_id,
    'lock_expires_at', v_lock_expires,
    'payment_cycle_id', v_offer.payment_cycle_id,
    'cancelled_payment_attempts', v_cancelled_pa,
    'detail', p_detail
  ));

  -- Check if queue batch is fully resolved
  IF v_queue.qty_remaining = 0 AND NOT EXISTS (
    SELECT 1 FROM released_stock_offers
    WHERE queue_id = v_queue.id
      AND status IN ('pending', 'accepted', 'adjustment_in_progress')
      AND id != p_offer_id
  ) THEN
    UPDATE released_stock_queue SET status = 'completed' WHERE id = v_queue.id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'completed', true,
    'new_reservation_id', v_new_res_id,
    'lock_expires_at', v_lock_expires,
    'payment_cycle_id', v_offer.payment_cycle_id,
    'cancelled_payment_attempts', v_cancelled_pa
  );
END;
$function$;
