-- ============================================================================
-- 0096: Pacote C — Payment Fee + Partial Capture
-- ============================================================================
--
-- Implements:
--   1. payment_fee_rates config (all rates = 0 initially)
--   2. Fee columns on payment_attempts
--   3. Estimated fee + fee snapshot on result_locks; 'superseded' status
--   4. card_captured_amount_centavos on orders
--   5. get_payment_fee_rate(method) — rate lookup by payment method
--   6. get_worst_case_fee_rate() — MAX of all configured rates
--   7. compute_final_customer_payable(order_id) — canonical payable amount
--   8. lock_result_for_payment — DROP+CREATE with fee subtraction
--   9. capture_card_payment — DROP+CREATE with partial capture support
--
-- Invariants:
--   - Fee rates stored as 0-1 decimals (0.0199 = 1.99%)
--   - Estimated fee uses worst-case rate (customer can switch method after lock)
--   - card_captured_amount_centavos is the ONLY source of truth for card payments
--   - No reference to refunds table (created in 0097)
--
-- Dependencies: 0076 (result_locks, credit_ledger), 0081 (payment_attempts),
--               0084 (card authorization lifecycle)
-- ============================================================================

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Config: payment_fee_rates
-- ═══════════════════════════════════════════════════════════════════════════

INSERT INTO public.ccm_configs (key, scope, value)
VALUES (
  'payment_fee_rates',
  'global',
  '{"pix":0,"cartao_credito":0,"cartao_debito":0}'
)
ON CONFLICT (scope, key) DO NOTHING;

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. Schema — payment_attempts: fee columns
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.payment_attempts
  ADD COLUMN IF NOT EXISTS fee_centavos      int DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fee_source        text,
  ADD COLUMN IF NOT EXISTS fee_rate_snapshot jsonb;

-- fee_source CHECK (nullable — NULL when no fee recorded yet)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pa_fee_source_check' AND conrelid = 'public.payment_attempts'::regclass
  ) THEN
    ALTER TABLE public.payment_attempts
      ADD CONSTRAINT pa_fee_source_check
      CHECK (fee_source IS NULL OR fee_source IN ('config', 'manual', 'override'));
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. Schema — result_locks: estimated fee + superseded status
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.result_locks
  ADD COLUMN IF NOT EXISTS estimated_payment_fee_centavos int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fee_rate_snapshot              jsonb;

-- Extend status CHECK to include 'superseded'
ALTER TABLE public.result_locks DROP CONSTRAINT IF EXISTS rl_status_check;
ALTER TABLE public.result_locks ADD CONSTRAINT rl_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'auto_approved', 'superseded'));

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. Schema — orders: card_captured_amount_centavos
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS card_captured_amount_centavos int;

COMMENT ON COLUMN public.orders.card_captured_amount_centavos IS
  'Actual amount captured from card authorization. May be less than card_amount_centavos (partial capture). This is the financial source of truth for card payments, NOT card_amount_centavos.';

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. Helper: get_payment_fee_rate(p_method text)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.get_payment_fee_rate(p_method text)
RETURNS numeric
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rates jsonb;
  v_key text;
  v_rate numeric;
BEGIN
  SELECT (value #>> '{}')::jsonb INTO v_rates
  FROM ccm_configs
  WHERE key = 'payment_fee_rates' AND scope = 'global'
  LIMIT 1;

  IF v_rates IS NULL THEN
    RETURN 0;
  END IF;

  -- Map payment method names to config keys
  CASE p_method
    WHEN 'pix' THEN v_key := 'pix';
    WHEN 'cartao-credito' THEN v_key := 'cartao_credito';
    WHEN 'cartao-debito' THEN v_key := 'cartao_debito';
    ELSE RETURN 0;
  END CASE;

  v_rate := (v_rates ->> v_key)::numeric;
  RETURN COALESCE(v_rate, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.get_payment_fee_rate(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_payment_fee_rate(text) FROM anon;
REVOKE ALL ON FUNCTION public.get_payment_fee_rate(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_payment_fee_rate(text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. Helper: get_worst_case_fee_rate()
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.get_worst_case_fee_rate()
RETURNS numeric
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rates jsonb;
  v_max numeric := 0;
  v_val numeric;
  v_key text;
BEGIN
  SELECT (value #>> '{}')::jsonb INTO v_rates
  FROM ccm_configs
  WHERE key = 'payment_fee_rates' AND scope = 'global'
  LIMIT 1;

  IF v_rates IS NULL THEN
    RETURN 0;
  END IF;

  FOR v_key IN SELECT jsonb_object_keys(v_rates)
  LOOP
    v_val := COALESCE((v_rates ->> v_key)::numeric, 0);
    IF v_val > v_max THEN
      v_max := v_val;
    END IF;
  END LOOP;

  RETURN v_max;
END;
$$;

REVOKE ALL ON FUNCTION public.get_worst_case_fee_rate() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_worst_case_fee_rate() FROM anon;
REVOKE ALL ON FUNCTION public.get_worst_case_fee_rate() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_worst_case_fee_rate() TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. Helper: compute_final_customer_payable(p_order_id uuid)
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.compute_final_customer_payable(p_order_id uuid)
RETURNS int
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_items_total int;
  v_order record;
BEGIN
  -- Sum of active items (not removed)
  SELECT COALESCE(SUM(line_centavos), 0) INTO v_items_total
  FROM order_items
  WHERE order_id = p_order_id
    AND removal_reason IS NULL;

  -- Load order-level adjustments
  SELECT discount_centavos, freight_centavos
  INTO v_order
  FROM orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  RETURN GREATEST(
    v_items_total
    - COALESCE(v_order.discount_centavos, 0)
    + COALESCE(v_order.freight_centavos, 0),
    0
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_final_customer_payable(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.compute_final_customer_payable(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.compute_final_customer_payable(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.compute_final_customer_payable(uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. DROP + CREATE: lock_result_for_payment (with estimated fee)
-- ═══════════════════════════════════════════════════════════════════════════
-- Same signature as 0076. Adds worst-case fee estimation to projected result.

DROP FUNCTION IF EXISTS public.lock_result_for_payment(uuid, text);

CREATE FUNCTION public.lock_result_for_payment(
  p_order_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_flag boolean;
  v_order record;
  v_supplier_cost int;
  v_supplier_freight int;
  v_credit_discount int;
  v_revenue int;
  v_projected_result int;
  v_min_result int;
  v_max_discount_pct int;
  v_status text;
  v_lock_id uuid;
  v_config jsonb;
  v_worst_fee_rate numeric;
  v_estimated_fee int;
BEGIN
  v_flag := is_ccm_result_protection_enabled();
  IF NOT v_flag THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'Feature flag OFF');
  END IF;

  -- Lock and load the order
  SELECT * INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado');
  END IF;

  -- Load config
  SELECT COALESCE((SELECT (value)::text::int FROM ccm_configs
    WHERE key = 'min_result_centavos' AND scope = 'global' LIMIT 1), 0)
  INTO v_min_result;

  SELECT COALESCE((SELECT (value)::text::int FROM ccm_configs
    WHERE key = 'max_internal_discount_pct' AND scope = 'global' LIMIT 1), 100)
  INTO v_max_discount_pct;

  v_config := jsonb_build_object(
    'min_result_centavos', v_min_result,
    'max_internal_discount_pct', v_max_discount_pct
  );

  -- Calculate supplier cost: sum of supplier_cost_centavos × qty from order_items
  SELECT COALESCE(SUM(
    COALESCE(oi.supplier_cost_centavos, oi.unit_price_centavos) * oi.qty
  ), 0) INTO v_supplier_cost
  FROM order_items oi WHERE oi.order_id = p_order_id AND oi.qty > 0;

  -- Calculate supplier freight allocated to this order
  SELECT COALESCE(SUM(fa.freight_allocated_centavos), 0) INTO v_supplier_freight
  FROM freight_allocations fa WHERE fa.order_id = p_order_id;

  -- Calculate credit discount reserved for this order
  SELECT COALESCE(SUM(amount_centavos) FILTER (WHERE movement_type = 'credit_reserved'), 0)
       - COALESCE(SUM(amount_centavos) FILTER (WHERE movement_type = 'credit_released'), 0)
  INTO v_credit_discount
  FROM credit_ledger WHERE order_id = p_order_id;
  IF v_credit_discount < 0 THEN v_credit_discount := 0; END IF;

  -- Revenue = total paid by customer
  v_revenue := v_order.total_centavos;

  -- Estimated payment fee (worst-case: customer hasn't chosen method yet)
  v_worst_fee_rate := get_worst_case_fee_rate();
  v_estimated_fee := CEIL(v_revenue * v_worst_fee_rate);

  -- Projected result = revenue - supplier_cost - supplier_freight - credit_discount - estimated_fee
  v_projected_result := v_revenue - v_supplier_cost - v_supplier_freight - v_credit_discount - v_estimated_fee;

  -- Decide: auto_approved if result >= min_result, pending otherwise
  IF v_projected_result >= v_min_result THEN
    v_status := 'auto_approved';
  ELSE
    v_status := 'pending';
  END IF;

  -- Insert result lock
  INSERT INTO result_locks (
    order_id, revenue_centavos, discount_centavos, credit_discount_centavos,
    supplier_cost_centavos, supplier_freight_centavos,
    projected_result_centavos, min_result_centavos,
    estimated_payment_fee_centavos, fee_rate_snapshot,
    status, config_snapshot, idempotency_key
  ) VALUES (
    p_order_id, v_revenue, v_order.discount_centavos, v_credit_discount,
    v_supplier_cost, v_supplier_freight,
    v_projected_result, v_min_result,
    v_estimated_fee, jsonb_build_object('worst_case_rate', v_worst_fee_rate),
    v_status, v_config, p_idempotency_key
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_lock_id;

  IF v_lock_id IS NULL THEN
    -- Idempotent: return existing lock
    SELECT id, status INTO v_lock_id, v_status
    FROM result_locks WHERE idempotency_key = p_idempotency_key;
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'lock_id', v_lock_id, 'status', v_status);
  END IF;

  -- Update order result_protection_status
  UPDATE orders SET result_protection_status = v_status WHERE id = p_order_id;

  -- Register event
  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'result_lock_created', jsonb_build_object(
    'lock_id', v_lock_id,
    'status', v_status,
    'projected_result', v_projected_result,
    'min_result', v_min_result,
    'revenue', v_revenue,
    'supplier_cost', v_supplier_cost,
    'supplier_freight', v_supplier_freight,
    'credit_discount', v_credit_discount,
    'estimated_payment_fee', v_estimated_fee,
    'worst_case_fee_rate', v_worst_fee_rate
  ), 'system');

  -- If pending, create team notification
  IF v_status = 'pending' THEN
    UPDATE orders SET needs_team_intervention = true WHERE id = p_order_id;

    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, payload, idempotency_key
    ) VALUES (
      p_order_id,
      'result_below_minimum',
      'team',
      jsonb_build_object(
        'code', v_order.code,
        'projected_result', v_projected_result,
        'min_result', v_min_result,
        'estimated_payment_fee', v_estimated_fee,
        'lock_id', v_lock_id
      ),
      p_order_id || ':result_below_minimum:' || v_lock_id
    ) ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'lock_id', v_lock_id,
    'status', v_status,
    'projected_result', v_projected_result,
    'min_result', v_min_result,
    'revenue', v_revenue,
    'supplier_cost', v_supplier_cost,
    'supplier_freight', v_supplier_freight,
    'credit_discount', v_credit_discount,
    'estimated_payment_fee', v_estimated_fee,
    'worst_case_fee_rate', v_worst_fee_rate
  );
END;
$$;

REVOKE ALL ON FUNCTION public.lock_result_for_payment(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lock_result_for_payment(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION public.lock_result_for_payment(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.lock_result_for_payment(uuid, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 9. DROP + CREATE: capture_card_payment (partial capture support)
-- ═══════════════════════════════════════════════════════════════════════════
-- New signature: adds p_captured_amount for partial capture.
-- Does NOT call auto_detect_refund_due (that's added in 0097).

DROP FUNCTION IF EXISTS public.capture_card_payment(uuid, uuid);

CREATE FUNCTION public.capture_card_payment(
  p_order_id uuid,
  p_captured_amount int,
  p_actor_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_final_payable int;
  v_actual_capture int;
BEGIN
  -- Lock and load
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  -- Idempotent: already captured
  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', true, 'already', true);
  END IF;

  -- Must be authorized
  IF v_order.payment_status <> 'autorizado' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_authorized',
      'current_status', v_order.payment_status);
  END IF;

  -- Validate captured amount
  IF p_captured_amount IS NULL OR p_captured_amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_captured_amount');
  END IF;

  IF p_captured_amount > COALESCE(v_order.card_amount_centavos, v_order.total_centavos) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'exceeds_authorized_amount',
      'authorized', COALESCE(v_order.card_amount_centavos, v_order.total_centavos),
      'requested', p_captured_amount);
  END IF;

  -- Cap at final customer payable (never capture more than owed)
  v_final_payable := compute_final_customer_payable(p_order_id);
  v_actual_capture := LEAST(p_captured_amount, v_final_payable);

  IF v_actual_capture <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'nothing_to_capture',
      'final_payable', v_final_payable);
  END IF;

  -- Persist capture
  UPDATE public.orders SET
    payment_status = 'pago',
    paid_at = now(),
    card_captured_at = now(),
    card_captured_amount_centavos = v_actual_capture
  WHERE id = p_order_id;

  -- Audit event
  INSERT INTO public.order_events (order_id, type, data, actor_kind, actor_id)
  VALUES (
    p_order_id,
    'cartao-capturado',
    jsonb_build_object(
      'cielo_payment_id', v_order.cielo_payment_id,
      'authorized_amount_centavos', COALESCE(v_order.card_amount_centavos, v_order.total_centavos),
      'captured_amount_centavos', v_actual_capture,
      'final_customer_payable', v_final_payable
    ),
    CASE WHEN p_actor_id IS NOT NULL THEN 'admin' ELSE 'system' END,
    p_actor_id
  );

  RETURN jsonb_build_object(
    'ok', true,
    'captured_amount', v_actual_capture,
    'final_payable', v_final_payable
  );
END;
$$;

REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, int, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, int, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, int, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.capture_card_payment(uuid, int, uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 10. Helper: record_payment_fee_on_latest_attempt(p_order_id uuid)
-- ═══════════════════════════════════════════════════════════════════════════
-- Called by backend after capture to record the actual fee on the payment attempt.

CREATE OR REPLACE FUNCTION public.record_payment_fee_on_latest_attempt(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_attempt record;
  v_rate numeric;
  v_fee int;
  v_captured int;
BEGIN
  -- Find the latest approved attempt for this order
  SELECT * INTO v_attempt
  FROM payment_attempts
  WHERE order_id = p_order_id
    AND result = 'approved'
  ORDER BY captured_at DESC NULLS LAST, created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Already has fee recorded
  IF v_attempt.fee_centavos IS NOT NULL AND v_attempt.fee_centavos > 0 THEN
    RETURN;
  END IF;

  -- Get fee rate for the payment method
  v_rate := get_payment_fee_rate(v_attempt.method);

  -- Get actual captured/paid amount
  SELECT COALESCE(card_captured_amount_centavos, total_centavos) INTO v_captured
  FROM orders WHERE id = p_order_id;

  v_fee := CEIL(COALESCE(v_captured, 0) * v_rate);

  UPDATE payment_attempts SET
    fee_centavos = v_fee,
    fee_source = 'config',
    fee_rate_snapshot = jsonb_build_object('method', v_attempt.method, 'rate', v_rate)
  WHERE id = v_attempt.id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_payment_fee_on_latest_attempt(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_payment_fee_on_latest_attempt(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.record_payment_fee_on_latest_attempt(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_fee_on_latest_attempt(uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 11. Update immutability trigger to include 'superseded'
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.result_lock_immutable_decision()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('approved', 'rejected', 'auto_approved', 'superseded') THEN
    RAISE EXCEPTION 'result_lock already decided: cannot modify';
  END IF;
  RETURN NEW;
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 12. Comments
-- ═══════════════════════════════════════════════════════════════════════════

COMMENT ON FUNCTION public.get_payment_fee_rate(text) IS
  'Pacote C: returns the fee rate (0-1) for a payment method from ccm_configs.';

COMMENT ON FUNCTION public.get_worst_case_fee_rate() IS
  'Pacote C: returns MAX fee rate across all methods. Used for estimated fee before method is known.';

COMMENT ON FUNCTION public.compute_final_customer_payable(uuid) IS
  'Pacote C: canonical customer payable = SUM(active items) - discount + freight. Source of truth for refund calculations.';

COMMENT ON FUNCTION public.lock_result_for_payment(uuid, text) IS
  'Pacote C: economic snapshot before payment. Now includes estimated worst-case payment fee in projected result.';

COMMENT ON FUNCTION public.capture_card_payment(uuid, int, uuid) IS
  'Pacote C: captures authorized card payment with explicit amount (partial capture). Does NOT trigger refund detection (see 0097).';

COMMENT ON FUNCTION public.record_payment_fee_on_latest_attempt(uuid) IS
  'Pacote C: records actual payment fee on the latest approved payment attempt for an order.';

COMMIT;
