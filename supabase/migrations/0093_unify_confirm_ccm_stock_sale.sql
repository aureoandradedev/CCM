-- ============================================================================
-- 0093: Unify confirm_ccm_stock_sale — merge overloads, fix queue race
-- ============================================================================
--
-- BUG: Two overloads existed on DEV:
--   (1) confirm_ccm_stock_sale(uuid)              — from 0092 (queue-aware, no rescue/movements)
--   (2) confirm_ccm_stock_sale(uuid, timestamptz)  — from 0065 (rescue/movements, no queue logic)
--
-- Backend (ccm-payment-lock.mjs:174) calls with {p_order_id, p_paid_at: null},
-- which matches overload (2) — the one WITHOUT queue protection. So when queue
-- flag is ON, paying an order does NOT cancel active queue offers (PAYMENT WINS
-- invariant is violated).
--
-- FIX: Merge both overloads into ONE canonical function that has:
--   - Atomic promote + inventory_movements (from 0065)
--   - Rescue expired locks (from 0065), EXTENDED to also rescue queue_reserved
--   - Queue race protection: cancel active offers for this order (from 0092)
--   - Queue rescue: reclaim stock sent to queue when payment arrives late
--   - Idempotency via unique partial index (from 0065)
--
-- DROP the ambiguous (uuid) overload.
--
-- Depends on: 0064, 0065, 0092
-- ============================================================================

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Extend released_stock_queue status CHECK to include 'reclaimed'
--    Used when a late payment rescues a queue_reserved reservation back to sold.
--    We UPDATE to 'reclaimed' instead of DELETE to preserve audit history
--    (released_stock_offers.queue_id has ON DELETE CASCADE).
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.released_stock_queue
  DROP CONSTRAINT IF EXISTS released_stock_queue_status_check;
ALTER TABLE public.released_stock_queue
  ADD CONSTRAINT released_stock_queue_status_check
  CHECK (status IN ('pending', 'processing', 'completed', 'exhausted', 'reclaimed'));

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. DROP the ambiguous (uuid) overload from 0092
-- ═══════════════════════════════════════════════════════════════════════════

DROP FUNCTION IF EXISTS public.confirm_ccm_stock_sale(uuid);

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. CREATE OR REPLACE the canonical (uuid, timestamptz) overload
--    Merges 0065 (rescue + movements + idempotency) with 0092 (queue race)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.confirm_ccm_stock_sale(
  p_order_id uuid,
  p_paid_at  timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now              timestamptz := now();
  v_sold_count       int := 0;
  v_rescued_count    int := 0;
  v_rescue_failed    int := 0;
  v_released_count   int := 0;
  v_movements_count  int := 0;
  v_cancelled_offers int := 0;
  v_queue_reclaimed  int := 0;
  v_queue_enabled    boolean;
  rec                record;
  v_offer_rec        record;
  v_available        int;
  v_fisico           int;
  v_committed        int;
BEGIN
  IF NOT is_ccm_stock_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'ccm_stock_disabled');
  END IF;

  v_queue_enabled := is_ccm_released_stock_queue_enabled();

  -- ═══════════════════════════════════════════════════════════════
  -- Step 1: Promote ACTIVE payment_locks → sold
  --         + create per-reservation inventory_movements (audit only)
  --         All in one atomic CTE chain. (from 0065)
  -- ═══════════════════════════════════════════════════════════════
  WITH promoted AS (
    UPDATE stock_reservations
    SET status = 'sold', sold_at = v_now
    WHERE order_id = p_order_id
      AND status = 'payment_lock'
      AND lock_expires_at > v_now
    RETURNING id, master_product_id, qty, order_item_id
  ),
  ins_movements AS (
    INSERT INTO inventory_movements (
      master_product_id, movement_type, quantity, unit_cost_centavos,
      source_order_id, source_reservation_id, reason
    )
    SELECT
      p.master_product_id,
      'sale_from_stock',
      -p.qty,
      inv.unit_cost_centavos,
      p_order_id,
      p.id,
      'ccm_direct_sale'
    FROM promoted p
    LEFT JOIN ccm_inventory inv ON inv.master_product_id = p.master_product_id
    ON CONFLICT (source_reservation_id)
      WHERE movement_type = 'sale_from_stock' AND source_reservation_id IS NOT NULL
      DO NOTHING
    RETURNING id
  )
  SELECT COUNT(*) INTO v_sold_count FROM promoted;

  SELECT COUNT(*) INTO v_movements_count
  FROM inventory_movements
  WHERE source_order_id = p_order_id
    AND movement_type = 'sale_from_stock';

  -- ═══════════════════════════════════════════════════════════════
  -- Step 2: Rescue expired-by-cron locks (from 0065, EXTENDED)
  --
  -- When payment is confirmed but cron already expired the lock:
  --   A) status = 'released' (legacy / queue flag OFF)
  --      Rescue if p_paid_at <= lock_expires_at or within 5-min grace
  --   B) status = 'queue_reserved' (queue flag ON)
  --      Same rescue criteria. Additionally reclaims the stock from
  --      the released_stock_queue and cancels any offers from that
  --      queue entry.
  --
  -- Each rescue re-checks inventory availability (FOR UPDATE on
  -- ccm_inventory) to prevent stealing stock from another order.
  -- ═══════════════════════════════════════════════════════════════
  FOR rec IN
    SELECT sr.id, sr.master_product_id, sr.qty, sr.order_item_id,
           sr.lock_expires_at, sr.status AS orig_status
    FROM stock_reservations sr
    WHERE sr.order_id = p_order_id
      AND sr.status IN ('released', 'queue_reserved')
      AND sr.lock_expires_at IS NOT NULL
      AND (
        (p_paid_at IS NOT NULL AND p_paid_at <= sr.lock_expires_at)
        OR
        (p_paid_at IS NULL AND sr.lock_expires_at > v_now - INTERVAL '5 minutes')
      )
    ORDER BY sr.master_product_id
    FOR UPDATE
  LOOP
    -- Lock inventory row and calculate real availability
    SELECT ci.quantity INTO v_fisico
    FROM ccm_inventory ci
    WHERE ci.master_product_id = rec.master_product_id
    FOR UPDATE;

    IF v_fisico IS NULL THEN
      v_fisico := 0;
    END IF;

    SELECT COALESCE(SUM(r.qty), 0) INTO v_committed
    FROM stock_reservations r
    WHERE r.master_product_id = rec.master_product_id
      AND r.id <> rec.id
      AND (
        r.status = 'sold'
        OR (r.status = 'payment_lock' AND r.lock_expires_at > v_now)
      );

    v_available := GREATEST(v_fisico - v_committed, 0);

    IF v_available >= rec.qty THEN
      -- Rescue: promote back to sold
      UPDATE stock_reservations
      SET status = 'sold', sold_at = v_now
      WHERE id = rec.id;

      -- Insert audit movement (idempotent)
      INSERT INTO inventory_movements (
        master_product_id, movement_type, quantity, unit_cost_centavos,
        source_order_id, source_reservation_id, reason
      )
      SELECT
        rec.master_product_id,
        'sale_from_stock',
        -rec.qty,
        inv.unit_cost_centavos,
        p_order_id,
        rec.id,
        'ccm_direct_sale_rescued'
      FROM ccm_inventory inv
      WHERE inv.master_product_id = rec.master_product_id
      ON CONFLICT (source_reservation_id)
        WHERE movement_type = 'sale_from_stock' AND source_reservation_id IS NOT NULL
        DO NOTHING;

      -- If queue_reserved: reclaim from queue + cancel downstream offers
      IF rec.orig_status = 'queue_reserved' AND v_queue_enabled THEN
        FOR v_offer_rec IN
          UPDATE released_stock_offers
          SET status = 'cancelled', responded_at = v_now
          WHERE queue_id IN (
            SELECT rsq.id FROM released_stock_queue rsq
            WHERE rsq.source_reservation_id = rec.id
          )
            AND status IN ('pending', 'accepted', 'adjustment_in_progress')
          RETURNING id, queue_id, qty_offered, qty_accepted
        LOOP
          v_cancelled_offers := v_cancelled_offers + 1;
        END LOOP;

        UPDATE released_stock_queue
        SET status = 'reclaimed', qty_remaining = 0, updated_at = v_now
        WHERE source_reservation_id = rec.id;

        v_queue_reclaimed := v_queue_reclaimed + 1;
      END IF;

      v_rescued_count := v_rescued_count + 1;
    ELSE
      v_rescue_failed := v_rescue_failed + 1;
    END IF;
  END LOOP;

  -- ═══════════════════════════════════════════════════════════════
  -- Step 3: Release remaining reservations and expired locks
  --         (from 0065)
  -- ═══════════════════════════════════════════════════════════════
  UPDATE stock_reservations
  SET status = 'released', released_at = v_now
  WHERE order_id = p_order_id
    AND status IN ('reservation', 'payment_lock');
  GET DIAGNOSTICS v_released_count = ROW_COUNT;

  -- ═══════════════════════════════════════════════════════════════
  -- Step 4: Queue race protection — cancel active offers targeting
  --         this order (PAYMENT WINS). (from 0092)
  --         When a customer pays, they no longer need stock offered
  --         from other orders' released stock queue.
  -- ═══════════════════════════════════════════════════════════════
  IF v_queue_enabled THEN
    FOR v_offer_rec IN
      UPDATE released_stock_offers
      SET status = 'cancelled', responded_at = v_now
      WHERE order_id = p_order_id
        AND status IN ('pending', 'accepted', 'adjustment_in_progress')
      RETURNING id, queue_id, qty_offered, qty_accepted
    LOOP
      UPDATE released_stock_queue
      SET qty_remaining = qty_remaining +
        COALESCE(v_offer_rec.qty_accepted, v_offer_rec.qty_offered)
      WHERE id = v_offer_rec.queue_id;

      v_cancelled_offers := v_cancelled_offers + 1;
    END LOOP;

    IF v_cancelled_offers > 0 THEN
      INSERT INTO order_events (order_id, type, data)
      VALUES (p_order_id, 'queue_offers_cancelled_payment_wins', jsonb_build_object(
        'cancelled_count', v_cancelled_offers,
        'queue_reclaimed', v_queue_reclaimed
      ));
    END IF;
  END IF;

  -- Recount movements (includes rescued ones)
  SELECT COUNT(*) INTO v_movements_count
  FROM inventory_movements
  WHERE source_order_id = p_order_id
    AND movement_type = 'sale_from_stock';

  RETURN jsonb_build_object(
    'ok', true,
    'sold_count', v_sold_count + v_rescued_count,
    'rescued_count', v_rescued_count,
    'rescue_failed', v_rescue_failed,
    'released_count', v_released_count,
    'movements_count', v_movements_count,
    'cancelled_offers', v_cancelled_offers,
    'queue_reclaimed', v_queue_reclaimed
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. Permissions: REVOKE from public/anon/authenticated, GRANT to service_role
--    The (uuid) overload permissions are moot after DROP.
--    The (uuid, timestamptz) overload from 0065 had no explicit REVOKE/GRANT,
--    so we set them correctly now.
-- ═══════════════════════════════════════════════════════════════════════════

REVOKE ALL ON FUNCTION public.confirm_ccm_stock_sale(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_ccm_stock_sale(uuid, timestamptz) TO service_role;

COMMIT;
