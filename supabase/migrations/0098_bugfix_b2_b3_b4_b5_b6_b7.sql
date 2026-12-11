-- ============================================================================
-- Migration 0098: Bug fixes B2, B3, B4, B5, B6, B7
-- ============================================================================
-- B7: IDOR fix — accept_order_adjustments now checks ownership
-- B3: PO creation uses confirmed quantities instead of requested
-- B4: Recalculate order total after customer accepts adjustments (sale price)
-- B5: Apply Pix discount when payment method is set
-- B6: Idempotent payment confirmation rejects cancelled orders
-- B2: Outbox auth is backend-only (no SQL change needed)
-- ============================================================================

BEGIN;

-- ============================================================================
-- B7: Fix IDOR in accept_order_adjustments
-- Add ownership check: auth.uid() must match order.profile_id
-- (service_role callers bypass the check)
-- Also includes B4: recalculate total_centavos from confirmed items
-- ============================================================================

CREATE OR REPLACE FUNCTION public.accept_order_adjustments(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_flag boolean;
  v_gate_result jsonb;
  v_caller_role text;
  v_new_subtotal bigint;
  v_new_total bigint;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado.');
  END IF;

  -- B7: Ownership check
  v_caller_role := current_setting('request.jwt.claim.role', true);
  IF v_caller_role IS DISTINCT FROM 'service_role' THEN
    IF v_order.profile_id IS NULL OR v_order.profile_id <> auth.uid() THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Acesso negado: pedido pertence a outro usuario.');
    END IF;
  END IF;

  IF v_order.order_status <> 'aguardando-confirmacao' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao esta aguardando aceite.');
  END IF;

  IF NOT v_order.customer_acceptance_required THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Este pedido nao requer aceite.');
  END IF;

  -- B4: Recalculate order total from confirmed items (sale price to customer)
  -- Uses the CUSTOMER's unit price (order_items.unit_price_centavos), not supplier cost.
  -- For confirmed items: use min(qty_confirmed, qty) * unit_price_centavos
  -- For items without confirmation (qty_confirmed IS NULL): keep original qty * unit_price_centavos
  -- For removed items (qty = 0 or removal_reason IS NOT NULL): exclude
  SELECT COALESCE(SUM(
    CASE
      WHEN oi.removal_reason IS NOT NULL THEN 0
      WHEN oi.qty_confirmed IS NOT NULL AND oi.qty_confirmed >= 0
        THEN LEAST(oi.qty_confirmed, oi.qty) * oi.unit_price_centavos
      ELSE oi.qty * oi.unit_price_centavos
    END
  ), 0) INTO v_new_subtotal
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  v_new_total := v_new_subtotal
    - COALESCE(v_order.discount_centavos, 0)
    + COALESCE(v_order.freight_centavos, 0);
  IF v_new_total < 0 THEN v_new_total := 0; END IF;

  UPDATE public.orders SET
    customer_accepted_at = now(),
    subtotal_centavos = v_new_subtotal,
    total_centavos = v_new_total,
    items_count = (SELECT COALESCE(SUM(
      CASE WHEN oi2.removal_reason IS NOT NULL THEN 0
           WHEN oi2.qty_confirmed IS NOT NULL AND oi2.qty_confirmed >= 0 THEN LEAST(oi2.qty_confirmed, oi2.qty)
           ELSE oi2.qty END
    ), 0) FROM public.order_items oi2 WHERE oi2.order_id = p_order_id)
  WHERE id = p_order_id;

  INSERT INTO public.order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'cliente_aceitou_ajuste', jsonb_build_object(
    'old_total', v_order.total_centavos,
    'new_total', v_new_total,
    'new_subtotal', v_new_subtotal
  ), 'customer');

  v_flag := is_ccm_supplier_backup_enabled();

  IF v_flag THEN
    v_gate_result := check_order_request_gate(p_order_id);
    RETURN jsonb_build_object('ok', true, 'mode', 'v2', 'gate_result', v_gate_result,
      'recalculated_total', v_new_total);
  ELSE
    UPDATE public.orders SET order_status = 'aguardando-pagamento'
    WHERE id = p_order_id AND order_status = 'aguardando-confirmacao';

    INSERT INTO public.order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    ) VALUES (
      p_order_id, 'pagamento_liberado', 'customer',
      COALESCE(v_order.profile_id::text, 'guest'),
      jsonb_build_object('code', v_order.code, 'total_centavos', v_new_total),
      p_order_id || ':pagamento_liberado:' || COALESCE(v_order.profile_id::text, 'guest')
    ) ON CONFLICT (idempotency_key) DO NOTHING;

    RETURN jsonb_build_object('ok', true, 'mode', 'legacy', 'recalculated_total', v_new_total);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.accept_order_adjustments(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.accept_order_adjustments(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.accept_order_adjustments(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.accept_order_adjustments(uuid) TO service_role;


-- ============================================================================
-- B3: Fix create_official_pos_from_requests to use confirmed quantities
-- Uses COALESCE(quantity_confirmed, quantity_requested) for qty
-- Uses COALESCE(cost_confirmed_centavos, unit_cost_centavos) for cost
-- ============================================================================

CREATE OR REPLACE FUNCTION public.create_official_pos_from_requests(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_req record;
  v_line record;
  v_po_id uuid;
  v_cycle_date date;
  v_created_count int := 0;
  v_items_count int := 0;
  v_effective_qty int;
  v_effective_cost int;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado.');
  END IF;

  -- G9: only after payment (also accept 'autorizado' for card authorize-only)
  IF v_order.payment_status NOT IN ('pago', 'autorizado') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao esta pago.');
  END IF;

  v_cycle_date := CURRENT_DATE;

  FOR v_req IN
    SELECT * FROM public.supplier_requests
    WHERE order_id = p_order_id
      AND status IN ('confirmado', 'confirmado_parcial', 'divergencia')
    ORDER BY supplier_id
  LOOP
    IF EXISTS (
      SELECT 1 FROM public.supplier_purchase_orders
      WHERE source_request_id = v_req.id
    ) THEN
      CONTINUE;
    END IF;

    INSERT INTO public.supplier_purchase_orders (
      supplier_id, cycle_date, status, source_request_id,
      supplier_confirmation_status
    )
    VALUES (
      v_req.supplier_id,
      v_cycle_date,
      'draft',
      v_req.id,
      v_req.status
    )
    RETURNING id INTO v_po_id;

    v_created_count := v_created_count + 1;

    FOR v_line IN
      SELECT * FROM public.supplier_request_lines
      WHERE supplier_request_id = v_req.id
        AND (status IS NULL OR status <> 'indisponivel')
    LOOP
      -- B3: use confirmed quantities/costs when available
      v_effective_qty := COALESCE(v_line.quantity_confirmed, v_line.quantity_requested);
      v_effective_cost := COALESCE(v_line.cost_confirmed_centavos, v_line.unit_cost_centavos);

      IF v_effective_qty <= 0 THEN CONTINUE; END IF;

      INSERT INTO public.purchase_order_items (
        purchase_order_id, master_product_id, product_name,
        quantity_units, unit_cost_centavos, subtotal_centavos,
        unidade_compra,
        qty_supplier_confirmed, supplier_item_status,
        cost_supplier_confirmed_centavos, supplier_notes
      )
      VALUES (
        v_po_id,
        v_line.master_product_id::uuid,
        v_line.product_name,
        v_effective_qty,
        v_effective_cost,
        v_effective_qty * v_effective_cost,
        COALESCE(v_line.unit, 'un'),
        v_line.quantity_confirmed,
        v_line.status,
        v_line.cost_confirmed_centavos,
        v_line.notes
      );
      v_items_count := v_items_count + 1;
    END LOOP;

    UPDATE public.supplier_purchase_orders SET
      item_count = (SELECT COUNT(*) FROM public.purchase_order_items WHERE purchase_order_id = v_po_id),
      subtotal_centavos = COALESCE((SELECT SUM(subtotal_centavos) FROM public.purchase_order_items WHERE purchase_order_id = v_po_id), 0),
      total_centavos = COALESCE((SELECT SUM(subtotal_centavos) FROM public.purchase_order_items WHERE purchase_order_id = v_po_id), 0)
    WHERE id = v_po_id;

    INSERT INTO public.order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      p_order_id,
      'po_oficial_criada',
      'supplier',
      v_req.supplier_id,
      jsonb_build_object('po_id', v_po_id, 'request_id', v_req.id),
      p_order_id || ':po_oficial_criada:' || v_req.supplier_id
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END LOOP;

  IF v_created_count > 0 THEN
    INSERT INTO public.order_events (order_id, type, data, actor_kind)
    VALUES (
      p_order_id,
      'pos_oficiais_criadas',
      jsonb_build_object('pos_created', v_created_count, 'items_created', v_items_count),
      'system'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'pos_created', v_created_count,
    'items_created', v_items_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_official_pos_from_requests(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_official_pos_from_requests(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.create_official_pos_from_requests(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.create_official_pos_from_requests(uuid) TO service_role;


-- ============================================================================
-- B5: RPC to apply Pix discount and set payment method atomically
-- Called by backend before creating Pix charge
-- ============================================================================

CREATE OR REPLACE FUNCTION public.apply_pix_discount(
  p_order_id uuid,
  p_pix_discount_pct numeric DEFAULT 5
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_discount_amount bigint;
  v_new_total bigint;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado.');
  END IF;

  IF v_order.order_status NOT IN ('aguardando-pagamento') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao esta aguardando pagamento.');
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', false, 'already_paid', true);
  END IF;

  -- Idempotent: if already set to pix with discount applied, return current total
  IF v_order.payment_method = 'pix' AND v_order.pix_discount_centavos IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true,
      'total_centavos', v_order.total_centavos,
      'pix_discount_centavos', v_order.pix_discount_centavos);
  END IF;

  -- Calculate Pix discount on subtotal (before freight, after item discounts)
  v_discount_amount := ROUND(v_order.subtotal_centavos * p_pix_discount_pct / 100);

  v_new_total := v_order.subtotal_centavos
    - v_discount_amount
    - COALESCE(v_order.discount_centavos, 0)
    + COALESCE(v_order.freight_centavos, 0);
  IF v_new_total < 1 THEN v_new_total := 1; END IF;

  UPDATE public.orders SET
    payment_method = 'pix',
    pix_discount_centavos = v_discount_amount,
    total_centavos = v_new_total
  WHERE id = p_order_id;

  INSERT INTO public.order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'desconto_pix_aplicado', jsonb_build_object(
    'pct', p_pix_discount_pct,
    'discount_centavos', v_discount_amount,
    'old_total', v_order.total_centavos,
    'new_total', v_new_total
  ), 'system');

  RETURN jsonb_build_object('ok', true,
    'total_centavos', v_new_total,
    'pix_discount_centavos', v_discount_amount,
    'old_total', v_order.total_centavos);
END;
$$;

-- Need column for Pix discount tracking
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'pix_discount_centavos')
  THEN
    ALTER TABLE public.orders ADD COLUMN pix_discount_centavos bigint;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.apply_pix_discount(uuid, numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_pix_discount(uuid, numeric) FROM anon;
GRANT EXECUTE ON FUNCTION public.apply_pix_discount(uuid, numeric) TO service_role;


-- ============================================================================
-- B6: Idempotent payment confirmation that rejects cancelled orders
-- RPC wrapper to safely confirm payment with order-status check
-- ============================================================================

CREATE OR REPLACE FUNCTION public.confirm_payment_safe(
  p_order_id uuid,
  p_extras jsonb DEFAULT '{}'::jsonb,
  p_actor_kind text DEFAULT 'system'
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
BEGIN
  SELECT id, order_status, payment_status, refund_status
  INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado.');
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', true, 'already_paid', true);
  END IF;

  IF v_order.order_status = 'cancelado' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido cancelado.', 'needs_refund', true);
  END IF;

  IF v_order.refund_status IN ('estornado', 'processando', 'incerto') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido em estorno.', 'needs_refund', true);
  END IF;

  -- Safe to confirm: update payment status
  UPDATE public.orders SET
    payment_status = 'pago',
    paid_at = now()
  WHERE id = p_order_id AND payment_status <> 'pago';

  -- Promote to em-separacao if awaiting payment
  IF v_order.order_status = 'aguardando-pagamento' THEN
    UPDATE public.orders SET order_status = 'em-separacao'
    WHERE id = p_order_id AND order_status = 'aguardando-pagamento';
  END IF;

  INSERT INTO public.order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'pagamento-confirmado', p_extras, p_actor_kind);

  RETURN jsonb_build_object('ok', true, 'confirmed', true);
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_payment_safe(uuid, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_payment_safe(uuid, jsonb, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.confirm_payment_safe(uuid, jsonb, text) TO service_role;


-- ============================================================================
-- Comments
-- ============================================================================

COMMENT ON FUNCTION public.accept_order_adjustments IS
  'B7+B4: Customer accepts adjustments with ownership check and total recalculation.';

COMMENT ON FUNCTION public.create_official_pos_from_requests IS
  'B3: Creates official POs using confirmed quantities/costs, not requested.';

COMMENT ON FUNCTION public.apply_pix_discount IS
  'B5: Atomically applies Pix discount and sets payment_method before gateway call.';

COMMENT ON FUNCTION public.confirm_payment_safe IS
  'B6: Idempotent payment confirmation that rejects cancelled/refunded orders.';


-- ============================================================================
-- B5 complement: Revert Pix discount when switching to card
-- Called by cobrarCartao before charging to ensure correct total
-- ============================================================================

CREATE OR REPLACE FUNCTION public.revert_pix_discount(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_restored_total bigint;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado.');
  END IF;

  -- Idempotent: nothing to revert if no Pix discount was applied
  IF v_order.pix_discount_centavos IS NULL OR v_order.pix_discount_centavos = 0 THEN
    RETURN jsonb_build_object('ok', true, 'noop', true, 'total_centavos', v_order.total_centavos);
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido ja pago, nao pode reverter desconto.');
  END IF;

  -- Restore total: add back the Pix discount
  v_restored_total := v_order.subtotal_centavos
    - COALESCE(v_order.discount_centavos, 0)
    + COALESCE(v_order.freight_centavos, 0);
  IF v_restored_total < 1 THEN v_restored_total := 1; END IF;

  UPDATE public.orders SET
    pix_discount_centavos = NULL,
    total_centavos = v_restored_total
  WHERE id = p_order_id;

  INSERT INTO public.order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'desconto_pix_revertido', jsonb_build_object(
    'reverted_discount_centavos', v_order.pix_discount_centavos,
    'old_total', v_order.total_centavos,
    'new_total', v_restored_total
  ), 'system');

  RETURN jsonb_build_object('ok', true,
    'total_centavos', v_restored_total,
    'reverted_discount_centavos', v_order.pix_discount_centavos);
END;
$$;

REVOKE ALL ON FUNCTION public.revert_pix_discount(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revert_pix_discount(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.revert_pix_discount(uuid) TO service_role;

COMMENT ON FUNCTION public.revert_pix_discount IS
  'B5: Reverses Pix discount when customer switches from Pix to card payment.';

COMMIT;
