-- ============================================================================
-- 0092: Pacote B — Released Stock Queue (Fila de Estoque Liberado)
-- ============================================================================
-- Implements spec Section 7.3: when a payment lock expires and the customer
-- hasn't paid, freed stock goes to a FIFO queue before becoming public.
--
-- Key invariants:
--   (1) ATOMIC transition: payment_lock → queue_reserved (Correção 1)
--       No unit passes through publicly-available state before queue processing
--   (2) FIFO by orders.created_at: who placed the product first gets offered first
--       DEPENDENCY: order_items.qty is immutable after INSERT today, so
--       orders.created_at is a valid FIFO key. If a future feature allows
--       the customer to ADD items or INCREASE qty after order creation,
--       the FIFO key must use the timestamp of the actual qty increment,
--       NOT inherit orders.created_at. Do not implement preemptively.
--   (3) 3-min offer window, 3-min adjustment window (configurable)
--   (4) Payment wins race vs queue adjustment (Correção 1 / Fase 9)
--   (5) payment_cycle_id preserves old attempts (Correção 2)
--   (6) After 2 failed rounds: end of queue or no-lock mode
--   (7) Flag OFF = zero behavioral change
--
-- Depends on: 0064, 0075, 0081, 0083, 0086
-- ============================================================================

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Feature flag + configs
-- ═══════════════════════════════════════════════════════════════════════════

INSERT INTO public.ccm_configs (key, scope, value) VALUES
  ('ccm_released_stock_queue_enabled', 'global', 'false'),
  ('queue_offer_timeout_minutes',      'global', '3'),
  ('queue_adjustment_timeout_minutes', 'global', '3'),
  ('queue_max_failed_rounds',          'global', '2')
ON CONFLICT (scope, key) DO NOTHING;

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. Fix outbox recipient_type CHECK (add 'system', needed by 0086+)
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.order_notification_outbox
  DROP CONSTRAINT IF EXISTS outbox_recipient_type_check;
ALTER TABLE public.order_notification_outbox
  ADD CONSTRAINT outbox_recipient_type_check
  CHECK (recipient_type IN ('customer', 'supplier', 'team', 'system'));

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. stock_reservations — add 'queue_reserved' status
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.stock_reservations
  DROP CONSTRAINT IF EXISTS stock_reservations_status_check;
ALTER TABLE public.stock_reservations
  ADD CONSTRAINT stock_reservations_status_check
  CHECK (status IN ('reservation', 'payment_lock', 'sold', 'released', 'queue_reserved'));

CREATE INDEX IF NOT EXISTS idx_stock_reservations_queue
  ON public.stock_reservations (master_product_id, qty)
  WHERE status = 'queue_reserved';

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. payment_attempts — add payment_cycle_id (Correção 2)
--    Groups attempts into cycles. Queue offer creates a new cycle; old
--    attempts keep their NULL/old cycle_id for auditability. Historical
--    records are NEVER deleted or reset.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.payment_attempts
  ADD COLUMN IF NOT EXISTS payment_cycle_id uuid;

CREATE INDEX IF NOT EXISTS idx_pa_cycle
  ON public.payment_attempts (payment_cycle_id)
  WHERE payment_cycle_id IS NOT NULL;

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. order_items — add queue_failed_rounds
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS queue_failed_rounds int NOT NULL DEFAULT 0;

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. Tables: released_stock_queue + released_stock_offers
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.released_stock_queue (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  master_product_id     uuid NOT NULL REFERENCES public.master_products(id),
  qty_released          int NOT NULL CHECK (qty_released > 0),
  qty_remaining         int NOT NULL CHECK (qty_remaining >= 0),
  source_order_id       uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  source_reservation_id uuid REFERENCES public.stock_reservations(id) ON DELETE SET NULL,
  status                text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'processing', 'completed', 'exhausted')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rsq_product_status
  ON public.released_stock_queue (master_product_id, status)
  WHERE status IN ('pending', 'processing');
CREATE INDEX IF NOT EXISTS idx_rsq_source
  ON public.released_stock_queue (source_order_id);

CREATE TRIGGER set_updated_at_released_stock_queue
  BEFORE UPDATE ON public.released_stock_queue
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE IF NOT EXISTS public.released_stock_offers (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_id                uuid NOT NULL REFERENCES public.released_stock_queue(id) ON DELETE CASCADE,
  order_id                uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  order_item_id           uuid NOT NULL REFERENCES public.order_items(id) ON DELETE CASCADE,
  qty_offered             int NOT NULL CHECK (qty_offered > 0),
  qty_accepted            int CHECK (qty_accepted IS NULL OR qty_accepted >= 0),
  status                  text NOT NULL DEFAULT 'pending'
                          CHECK (status IN (
                            'pending', 'accepted', 'declined', 'expired',
                            'adjustment_in_progress', 'completed', 'cancelled'
                          )),
  offer_expires_at        timestamptz NOT NULL,
  adjustment_expires_at   timestamptz,
  responded_at            timestamptz,
  adjustment_completed_at timestamptz,
  payment_cycle_id        uuid,
  idempotency_key         text NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rso_idempotency UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_rso_queue
  ON public.released_stock_offers (queue_id, status);
CREATE INDEX IF NOT EXISTS idx_rso_order
  ON public.released_stock_offers (order_id, status);
CREATE INDEX IF NOT EXISTS idx_rso_pending_expires
  ON public.released_stock_offers (offer_expires_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_rso_adjustment_expires
  ON public.released_stock_offers (adjustment_expires_at)
  WHERE status IN ('accepted', 'adjustment_in_progress');

CREATE TRIGGER set_updated_at_released_stock_offers
  BEFORE UPDATE ON public.released_stock_offers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. Updated view: ccm_stock_available
--    DROP + recreate because we add column na_fila.
--    disponivel = fisico - pagos - travados - na_fila
-- ═══════════════════════════════════════════════════════════════════════════

DROP VIEW IF EXISTS public.ccm_stock_available;

CREATE VIEW public.ccm_stock_available AS
SELECT
  ci.master_product_id,
  ci.quantity AS fisico,
  COALESCE(agg.pagos, 0)    AS pagos,
  COALESCE(agg.travados, 0) AS travados,
  COALESCE(agg.na_fila, 0)  AS na_fila,
  ci.quantity
    - COALESCE(agg.pagos, 0)
    - COALESCE(agg.travados, 0)
    - COALESCE(agg.na_fila, 0) AS disponivel
FROM public.ccm_inventory ci
LEFT JOIN LATERAL (
  SELECT
    SUM(CASE WHEN sr.status = 'sold'
             THEN sr.qty ELSE 0 END) AS pagos,
    SUM(CASE WHEN sr.status = 'payment_lock' AND sr.lock_expires_at > now()
             THEN sr.qty ELSE 0 END) AS travados,
    SUM(CASE WHEN sr.status = 'queue_reserved'
             THEN sr.qty ELSE 0 END) AS na_fila
  FROM public.stock_reservations sr
  WHERE sr.master_product_id = ci.master_product_id
    AND sr.status IN ('sold', 'payment_lock', 'queue_reserved')
) agg ON true;

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. Flag helper + config readers
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.is_ccm_released_stock_queue_enabled()
RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT value::boolean
     FROM ccm_configs
     WHERE key = 'ccm_released_stock_queue_enabled' AND scope = 'global'
     LIMIT 1),
    false
  );
$$;

CREATE OR REPLACE FUNCTION public.get_queue_config()
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_object_agg(key, value)
  FROM ccm_configs
  WHERE scope = 'global'
    AND key IN (
      'queue_offer_timeout_minutes',
      'queue_adjustment_timeout_minutes',
      'queue_max_failed_rounds'
    );
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 9. Modified RPC: expire_payment_locks (queue-aware)
--    Supersedes 0064 §10. When queue flag ON, expired payment locks go to
--    queue_reserved (ATOMIC, Correção 1) and queue batches are created.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.expire_payment_locks()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now     timestamptz := now();
  v_expired int := 0;
  v_queued  int := 0;
  v_queue_enabled boolean;
  v_rec     record;
BEGIN
  v_queue_enabled := is_ccm_released_stock_queue_enabled();

  IF v_queue_enabled THEN
    -- ATOMIC: payment_lock → queue_reserved (Correção 1)
    -- Stock NEVER passes through publicly-available state.
    FOR v_rec IN
      UPDATE stock_reservations
      SET status = 'queue_reserved', updated_at = v_now
      WHERE status = 'payment_lock' AND lock_expires_at <= v_now
      RETURNING id, master_product_id, qty, order_id
    LOOP
      INSERT INTO released_stock_queue (
        master_product_id, qty_released, qty_remaining,
        source_order_id, source_reservation_id
      ) VALUES (
        v_rec.master_product_id, v_rec.qty, v_rec.qty,
        v_rec.order_id, v_rec.id
      );
      v_queued := v_queued + 1;
    END LOOP;
    v_expired := v_queued;
  ELSE
    -- Legacy: payment_lock → released
    UPDATE stock_reservations
    SET status = 'released', released_at = v_now
    WHERE status = 'payment_lock' AND lock_expires_at <= v_now;
    GET DIAGNOSTICS v_expired = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'expired_count', v_expired,
    'queued_count', v_queued
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 10. Modified RPC: release_ccm_stock (queue-aware)
--     Supersedes 0064 §9. When queue flag ON, payment_lock items go to
--     queue_reserved; reservation items go to released (never held stock).
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.release_ccm_stock(
  p_order_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now     timestamptz := now();
  v_released int := 0;
  v_queued   int := 0;
  v_queue_enabled boolean;
  v_rec     record;
BEGIN
  IF NOT is_ccm_stock_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'ccm_stock_disabled');
  END IF;

  v_queue_enabled := is_ccm_released_stock_queue_enabled();

  IF v_queue_enabled THEN
    -- payment_lock → queue_reserved (atomic, Correção 1)
    FOR v_rec IN
      UPDATE stock_reservations
      SET status = 'queue_reserved', updated_at = v_now
      WHERE order_id = p_order_id AND status = 'payment_lock'
      RETURNING id, master_product_id, qty
    LOOP
      INSERT INTO released_stock_queue (
        master_product_id, qty_released, qty_remaining,
        source_order_id, source_reservation_id
      ) VALUES (
        v_rec.master_product_id, v_rec.qty, v_rec.qty,
        p_order_id, v_rec.id
      );
      v_queued := v_queued + 1;
    END LOOP;

    -- reservation → released (wasn't holding stock availability)
    UPDATE stock_reservations
    SET status = 'released', released_at = v_now
    WHERE order_id = p_order_id AND status = 'reservation';
    GET DIAGNOSTICS v_released = ROW_COUNT;
  ELSE
    -- Legacy: all non-sold → released
    UPDATE stock_reservations
    SET status = 'released', released_at = v_now
    WHERE order_id = p_order_id
      AND status IN ('reservation', 'payment_lock');
    GET DIAGNOSTICS v_released = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'released_count', v_released,
    'queued_count', v_queued
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 11. Modified RPC: confirm_ccm_stock_sale (race protection)
--     Supersedes 0064 §8. When queue flag ON and payment is confirmed,
--     cancel any active queue offers for this order and return stock to queue.
--     PAYMENT ALWAYS WINS (Fase 9).
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.confirm_ccm_stock_sale(
  p_order_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now            timestamptz := now();
  v_sold_count     int := 0;
  v_released_count int := 0;
  v_cancelled_offers int := 0;
  v_offer_rec      record;
BEGIN
  IF NOT is_ccm_stock_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'ccm_stock_disabled');
  END IF;

  -- Promote active locks to sold
  UPDATE stock_reservations
  SET status = 'sold', sold_at = v_now
  WHERE order_id = p_order_id
    AND status = 'payment_lock'
    AND lock_expires_at > v_now;
  GET DIAGNOSTICS v_sold_count = ROW_COUNT;

  -- Release any remaining reservations (supplier-flow or expired locks)
  UPDATE stock_reservations
  SET status = 'released', released_at = v_now
  WHERE order_id = p_order_id
    AND status IN ('reservation', 'payment_lock');
  GET DIAGNOSTICS v_released_count = ROW_COUNT;

  -- Queue race protection: cancel active offers for this order (PAYMENT WINS)
  IF is_ccm_released_stock_queue_enabled() THEN
    FOR v_offer_rec IN
      UPDATE released_stock_offers
      SET status = 'cancelled', responded_at = v_now
      WHERE order_id = p_order_id
        AND status IN ('pending', 'accepted', 'adjustment_in_progress')
      RETURNING id, queue_id, qty_offered, qty_accepted
    LOOP
      -- Return qty to queue: pending → full qty, accepted/adj → only accepted portion
      -- (surplus was already returned to queue in respond_queue_offer)
      UPDATE released_stock_queue
      SET qty_remaining = qty_remaining +
        COALESCE(v_offer_rec.qty_accepted, v_offer_rec.qty_offered)
      WHERE id = v_offer_rec.queue_id;

      v_cancelled_offers := v_cancelled_offers + 1;
    END LOOP;

    IF v_cancelled_offers > 0 THEN
      INSERT INTO order_events (order_id, type, data)
      VALUES (p_order_id, 'queue_offers_cancelled_payment_wins', jsonb_build_object(
        'cancelled_count', v_cancelled_offers
      ));
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'sold_count', v_sold_count,
    'released_count', v_released_count,
    'cancelled_offers', v_cancelled_offers
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 12. RPC: process_released_stock_queue (cron)
--     Finds FIFO candidates for pending queue batches and creates offers.
--     FIFO key: orders.created_at (all items in an order share the same ts).
--     2-round rule: skip if queue_failed_rounds >= max AND others wait.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.process_released_stock_queue()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now              timestamptz := now();
  v_offer_timeout    int;
  v_max_rounds       int;
  v_total_offers     int := 0;
  v_total_exhausted  int := 0;
  v_queue            record;
  v_candidate        record;
  v_qty_to_offer     int;
  v_offer_expires    timestamptz;
  v_batch_offers     int;
  v_offer_id         uuid;
BEGIN
  IF NOT is_ccm_released_stock_queue_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  v_offer_timeout := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'queue_offer_timeout_minutes' AND scope = 'global'), 3);
  v_max_rounds := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'queue_max_failed_rounds' AND scope = 'global'), 2);

  v_offer_expires := v_now + (v_offer_timeout || ' minutes')::interval;

  FOR v_queue IN
    SELECT rsq.id, rsq.master_product_id, rsq.qty_remaining,
           rsq.source_order_id, rsq.source_reservation_id
    FROM released_stock_queue rsq
    WHERE rsq.status IN ('pending', 'processing')
      AND rsq.qty_remaining > 0
      AND NOT EXISTS (
        SELECT 1 FROM released_stock_offers rso
        WHERE rso.queue_id = rsq.id
          AND rso.status IN ('pending', 'accepted', 'adjustment_in_progress')
      )
    ORDER BY rsq.created_at ASC
    FOR UPDATE OF rsq SKIP LOCKED
    LIMIT 20
  LOOP
    UPDATE released_stock_queue SET status = 'processing' WHERE id = v_queue.id;
    v_batch_offers := 0;

    FOR v_candidate IN
      SELECT
        oi.id AS order_item_id,
        oi.order_id,
        oi.qty AS total_qty,
        oi.queue_failed_rounds,
        COALESCE(sr_stock.stock_qty, 0) AS stock_qty
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      LEFT JOIN LATERAL (
        SELECT SUM(sr.qty) AS stock_qty
        FROM stock_reservations sr
        WHERE sr.order_item_id = oi.id
          AND sr.status IN ('reservation', 'payment_lock', 'sold')
      ) sr_stock ON true
      WHERE oi.master_product_id = v_queue.master_product_id
        AND o.id != v_queue.source_order_id
        AND o.order_status IN ('aguardando-pagamento', 'aguardando-confirmacao')
        AND o.payment_status NOT IN ('pago', 'expirado')
        AND oi.qty - COALESCE(sr_stock.stock_qty, 0) > 0
        -- Exclude items with active offers already
        AND NOT EXISTS (
          SELECT 1 FROM released_stock_offers rso
          WHERE rso.order_item_id = oi.id
            AND rso.status IN ('pending', 'accepted', 'adjustment_in_progress')
        )
        -- 2-round rule: skip if exceeded AND others wait
        AND (
          oi.queue_failed_rounds < v_max_rounds
          OR NOT EXISTS (
            SELECT 1 FROM order_items oi2
            JOIN orders o2 ON o2.id = oi2.order_id
            WHERE oi2.master_product_id = v_queue.master_product_id
              AND oi2.id != oi.id
              AND o2.order_status IN ('aguardando-pagamento', 'aguardando-confirmacao')
              AND o2.payment_status NOT IN ('pago', 'expirado')
              AND oi2.queue_failed_rounds < v_max_rounds
          )
        )
      ORDER BY
        (CASE WHEN oi.queue_failed_rounds < v_max_rounds THEN 0 ELSE 1 END),
        o.created_at ASC
      LIMIT 10
    LOOP
      EXIT WHEN v_queue.qty_remaining <= 0;

      v_qty_to_offer := LEAST(
        v_queue.qty_remaining,
        v_candidate.total_qty - v_candidate.stock_qty
      );

      INSERT INTO released_stock_offers (
        queue_id, order_id, order_item_id, qty_offered, status,
        offer_expires_at, idempotency_key
      ) VALUES (
        v_queue.id, v_candidate.order_id, v_candidate.order_item_id,
        v_qty_to_offer, 'pending', v_offer_expires,
        v_queue.id || ':' || v_candidate.order_item_id
      )
      ON CONFLICT (idempotency_key) DO NOTHING;

      IF FOUND THEN
        v_offer_id := (
          SELECT id FROM released_stock_offers
          WHERE idempotency_key = v_queue.id || ':' || v_candidate.order_item_id
        );

        v_queue.qty_remaining := v_queue.qty_remaining - v_qty_to_offer;
        UPDATE released_stock_queue
        SET qty_remaining = v_queue.qty_remaining
        WHERE id = v_queue.id;

        INSERT INTO order_notification_outbox (
          order_id, event_type, recipient_type, recipient_id,
          payload, idempotency_key
        ) VALUES (
          v_candidate.order_id,
          'queue_stock_offer',
          'customer',
          v_candidate.order_id::text,
          jsonb_build_object(
            'offer_id', v_offer_id,
            'master_product_id', v_queue.master_product_id,
            'qty_offered', v_qty_to_offer,
            'expires_at', v_offer_expires
          ),
          'queue_offer:' || v_queue.id || ':' || v_candidate.order_item_id
        )
        ON CONFLICT (idempotency_key) DO NOTHING;

        INSERT INTO order_events (order_id, type, data)
        VALUES (v_candidate.order_id, 'queue_stock_offered', jsonb_build_object(
          'queue_id', v_queue.id,
          'offer_id', v_offer_id,
          'master_product_id', v_queue.master_product_id,
          'qty_offered', v_qty_to_offer,
          'expires_at', v_offer_expires
        ));

        v_batch_offers := v_batch_offers + 1;
        v_total_offers := v_total_offers + 1;
      END IF;
    END LOOP;

    -- No candidates found → release stock to public
    IF v_batch_offers = 0 AND v_queue.qty_remaining > 0 THEN
      UPDATE released_stock_queue
      SET status = 'exhausted', qty_remaining = 0
      WHERE id = v_queue.id;

      UPDATE stock_reservations
      SET status = 'released', released_at = v_now
      WHERE id = v_queue.source_reservation_id
        AND status = 'queue_reserved';

      v_total_exhausted := v_total_exhausted + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'offers_created', v_total_offers,
    'queues_exhausted', v_total_exhausted
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 13. RPC: expire_queue_offers (cron)
--     Expires pending offers past their timeout. Returns qty to queue.
--     Expires adjustment windows past their timeout.
--     Increments queue_failed_rounds per expired/timed-out offer.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.expire_queue_offers()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now                  timestamptz := now();
  v_expired_offers       int := 0;
  v_expired_adjustments  int := 0;
  v_rec                  record;
BEGIN
  IF NOT is_ccm_released_stock_queue_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  -- 1. Expire pending offers past their timeout
  FOR v_rec IN
    UPDATE released_stock_offers
    SET status = 'expired', updated_at = v_now
    WHERE status = 'pending' AND offer_expires_at <= v_now
    RETURNING id, queue_id, order_id, order_item_id, qty_offered
  LOOP
    UPDATE released_stock_queue
    SET qty_remaining = qty_remaining + v_rec.qty_offered
    WHERE id = v_rec.queue_id;

    UPDATE order_items
    SET queue_failed_rounds = queue_failed_rounds + 1
    WHERE id = v_rec.order_item_id;

    INSERT INTO order_events (order_id, type, data)
    VALUES (v_rec.order_id, 'queue_offer_expired', jsonb_build_object(
      'offer_id', v_rec.id,
      'qty_offered', v_rec.qty_offered
    ));

    v_expired_offers := v_expired_offers + 1;
  END LOOP;

  -- 2. Expire accepted/adjustment_in_progress past adjustment timeout
  FOR v_rec IN
    UPDATE released_stock_offers
    SET status = 'expired', updated_at = v_now
    WHERE status IN ('accepted', 'adjustment_in_progress')
      AND adjustment_expires_at IS NOT NULL
      AND adjustment_expires_at <= v_now
    RETURNING id, queue_id, order_id, order_item_id, qty_offered, qty_accepted
  LOOP
    UPDATE released_stock_queue
    SET qty_remaining = qty_remaining + COALESCE(v_rec.qty_accepted, v_rec.qty_offered)
    WHERE id = v_rec.queue_id;

    UPDATE order_items
    SET queue_failed_rounds = queue_failed_rounds + 1
    WHERE id = v_rec.order_item_id;

    INSERT INTO order_events (order_id, type, data)
    VALUES (v_rec.order_id, 'queue_adjustment_expired', jsonb_build_object(
      'offer_id', v_rec.id,
      'qty_accepted', v_rec.qty_accepted,
      'qty_offered', v_rec.qty_offered
    ));

    v_expired_adjustments := v_expired_adjustments + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'expired_offers', v_expired_offers,
    'expired_adjustments', v_expired_adjustments
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 14. RPC: respond_queue_offer (customer response)
--     p_response: 'accept' or 'decline'
--     p_accepted_qty: NULL = full accept, int = partial
--     Race protection (Fase 9): checks payment_status under FOR UPDATE.
--     If payment came in → PAYMENT WINS, offer cancelled.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.respond_queue_offer(
  p_offer_id     uuid,
  p_response     text,
  p_accepted_qty int DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now                timestamptz := now();
  v_offer              record;
  v_order              record;
  v_adjustment_timeout int;
  v_adjustment_expires timestamptz;
  v_cycle_id           uuid;
  v_surplus            int;
  v_accepted           int;
BEGIN
  IF NOT is_ccm_released_stock_queue_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  IF p_response NOT IN ('accept', 'decline') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_response');
  END IF;

  -- Lock offer
  SELECT * INTO v_offer FROM released_stock_offers
  WHERE id = p_offer_id FOR UPDATE;

  IF v_offer IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'offer_not_found');
  END IF;
  IF v_offer.status != 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'offer_not_pending', 'current_status', v_offer.status);
  END IF;
  IF v_offer.offer_expires_at <= v_now THEN
    RETURN jsonb_build_object('ok', false, 'error', 'offer_expired');
  END IF;

  -- Lock order (race protection, Fase 9)
  SELECT * INTO v_order FROM orders WHERE id = v_offer.order_id FOR UPDATE;

  -- Race check: payment wins
  IF v_order.payment_status = 'pago' THEN
    UPDATE released_stock_offers
    SET status = 'cancelled', responded_at = v_now
    WHERE id = p_offer_id;

    UPDATE released_stock_queue
    SET qty_remaining = qty_remaining + v_offer.qty_offered
    WHERE id = v_offer.queue_id;

    INSERT INTO order_events (order_id, type, data)
    VALUES (v_offer.order_id, 'queue_offer_cancelled_payment_wins', jsonb_build_object(
      'offer_id', p_offer_id
    ));

    RETURN jsonb_build_object('ok', true, 'cancelled', true, 'reason', 'payment_wins');
  END IF;

  -- ── Decline ──────────────────────────────────────────────────────────
  IF p_response = 'decline' THEN
    UPDATE released_stock_offers
    SET status = 'declined', responded_at = v_now
    WHERE id = p_offer_id;

    UPDATE released_stock_queue
    SET qty_remaining = qty_remaining + v_offer.qty_offered
    WHERE id = v_offer.queue_id;

    UPDATE order_items
    SET queue_failed_rounds = queue_failed_rounds + 1
    WHERE id = v_offer.order_item_id;

    INSERT INTO order_events (order_id, type, data)
    VALUES (v_offer.order_id, 'queue_offer_declined', jsonb_build_object(
      'offer_id', p_offer_id, 'qty_offered', v_offer.qty_offered
    ));

    RETURN jsonb_build_object('ok', true, 'declined', true);
  END IF;

  -- ── Accept ───────────────────────────────────────────────────────────
  v_adjustment_timeout := COALESCE(
    (SELECT value::int FROM ccm_configs
     WHERE key = 'queue_adjustment_timeout_minutes' AND scope = 'global'), 3);
  v_adjustment_expires := v_now + (v_adjustment_timeout || ' minutes')::interval;
  v_cycle_id := gen_random_uuid();

  -- Partial accept
  IF p_accepted_qty IS NOT NULL AND p_accepted_qty < v_offer.qty_offered THEN
    IF p_accepted_qty <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'invalid_accepted_qty');
    END IF;
    v_accepted := p_accepted_qty;
    v_surplus := v_offer.qty_offered - p_accepted_qty;
  ELSE
    v_accepted := v_offer.qty_offered;
    v_surplus := 0;
  END IF;

  UPDATE released_stock_offers
  SET status = 'accepted',
      qty_accepted = v_accepted,
      responded_at = v_now,
      adjustment_expires_at = v_adjustment_expires,
      payment_cycle_id = v_cycle_id
  WHERE id = p_offer_id;

  -- Return surplus to queue if partial accept
  IF v_surplus > 0 THEN
    UPDATE released_stock_queue
    SET qty_remaining = qty_remaining + v_surplus
    WHERE id = v_offer.queue_id;
  END IF;

  -- Outbox: backend processes adjustment (cancel Pix, check bank, adjust items)
  INSERT INTO order_notification_outbox (
    order_id, event_type, recipient_type, recipient_id,
    payload, idempotency_key
  ) VALUES (
    v_offer.order_id,
    'queue_adjustment',
    'system',
    'queue',
    jsonb_build_object(
      'offer_id', p_offer_id,
      'order_item_id', v_offer.order_item_id,
      'qty_accepted', v_accepted,
      'payment_cycle_id', v_cycle_id,
      'adjustment_expires_at', v_adjustment_expires,
      'queue_id', v_offer.queue_id,
      'master_product_id', (SELECT master_product_id FROM released_stock_queue WHERE id = v_offer.queue_id)
    ),
    'queue_adjust:' || p_offer_id
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  INSERT INTO order_events (order_id, type, data)
  VALUES (v_offer.order_id, 'queue_offer_accepted', jsonb_build_object(
    'offer_id', p_offer_id,
    'qty_accepted', v_accepted,
    'surplus', v_surplus,
    'adjustment_expires_at', v_adjustment_expires,
    'payment_cycle_id', v_cycle_id
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'accepted', true,
    'qty_accepted', v_accepted,
    'surplus', v_surplus,
    'adjustment_expires_at', v_adjustment_expires,
    'payment_cycle_id', v_cycle_id
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 15. RPC: complete_queue_adjustment (called by backend after processing)
--     Creates a new stock reservation for the accepting customer.
--     Cancels old active payment_attempts (preserving history via cycle_id).
--     Resets payment_deadline_at so open_payment_window can set a new one.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.complete_queue_adjustment(
  p_offer_id uuid,
  p_detail   jsonb DEFAULT '{}'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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

  -- Reduce source queue_reserved reservation
  -- (The qty_accepted has been allocated to the new customer's reservation)
  IF v_queue.source_reservation_id IS NOT NULL THEN
    UPDATE stock_reservations
    SET qty = qty - v_offer.qty_accepted
    WHERE id = v_queue.source_reservation_id
      AND status = 'queue_reserved';

    -- If source reservation qty dropped to 0, release it
    UPDATE stock_reservations
    SET status = 'released', released_at = v_now
    WHERE id = v_queue.source_reservation_id
      AND status = 'queue_reserved'
      AND qty <= 0;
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
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 16. pg_cron jobs
-- ═══════════════════════════════════════════════════════════════════════════

SELECT cron.schedule(
  'process-released-stock-queue',
  '* * * * *',
  $$SELECT public.process_released_stock_queue()$$
);

SELECT cron.schedule(
  'expire-queue-offers',
  '* * * * *',
  $$SELECT public.expire_queue_offers()$$
);

-- ═══════════════════════════════════════════════════════════════════════════
-- 17. RLS policies
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.released_stock_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.released_stock_offers ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'released_stock_queue' AND policyname = 'rsq_service_all'
  ) THEN
    CREATE POLICY rsq_service_all ON public.released_stock_queue
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'released_stock_queue' AND policyname = 'rsq_admin_select'
  ) THEN
    CREATE POLICY rsq_admin_select ON public.released_stock_queue
      FOR SELECT TO authenticated USING (public.is_admin());
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'released_stock_offers' AND policyname = 'rso_service_all'
  ) THEN
    CREATE POLICY rso_service_all ON public.released_stock_offers
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'released_stock_offers' AND policyname = 'rso_admin_select'
  ) THEN
    CREATE POLICY rso_admin_select ON public.released_stock_offers
      FOR SELECT TO authenticated USING (public.is_admin());
  END IF;
END $$;

-- Customer can see offers for their own orders
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'released_stock_offers' AND policyname = 'rso_customer_select'
  ) THEN
    CREATE POLICY rso_customer_select ON public.released_stock_offers
      FOR SELECT TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.id = released_stock_offers.order_id
            AND o.profile_id = auth.uid()
        )
      );
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 18. Permissions
-- ═══════════════════════════════════════════════════════════════════════════

-- Flag + config helpers
REVOKE ALL ON FUNCTION public.is_ccm_released_stock_queue_enabled() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_queue_config() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_ccm_released_stock_queue_enabled() TO service_role;
GRANT EXECUTE ON FUNCTION public.get_queue_config() TO service_role;

-- Modified RPCs (re-grant, supersede 0089)
REVOKE ALL ON FUNCTION public.expire_payment_locks() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_ccm_stock(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_ccm_stock_sale(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_payment_locks() TO service_role;
GRANT EXECUTE ON FUNCTION public.release_ccm_stock(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_ccm_stock_sale(uuid) TO service_role;

-- New RPCs
REVOKE ALL ON FUNCTION public.process_released_stock_queue() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_queue_offers() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.respond_queue_offer(uuid, text, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_queue_adjustment(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_released_stock_queue() TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_queue_offers() TO service_role;
GRANT EXECUTE ON FUNCTION public.respond_queue_offer(uuid, text, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_queue_adjustment(uuid, jsonb) TO service_role;

COMMIT;
