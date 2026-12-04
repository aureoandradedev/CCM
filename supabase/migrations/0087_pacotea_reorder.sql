-- ============================================================================
-- 0087: Pacote A — Refazer Pedido (reorder from cancelled)
-- ============================================================================
-- When a customer's order is cancelled by payment deadline expiry or shipping
-- cutoff, the items are preserved. The customer can "refazer pedido" to create
-- a new order from those items at current prices.
--
-- Spec ref: section 7.1 "Prazo vencido: itens salvos; [Refazer pedido]"
-- Spec ref: section 7.4 "Prazo vencido: ao refazer, preços acompanham a
--           plataforma, mostrados item a item"
--
-- Pattern: prepare (read-only) → frontend shows changes → backend creates order
-- Depends on: 0083, 0086
-- Gate: ccm_payment_cycle_v2_enabled
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. RPC: prepare_reorder — read-only, returns items for the reorder screen
-- ============================================================================
-- Returns items from a cancelled order that the customer can re-order.
-- Does NOT create any order — just provides the data for price comparison.

CREATE OR REPLACE FUNCTION public.prepare_reorder(
  p_order_id uuid,
  p_profile_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_items jsonb;
  v_eligible boolean;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  -- Validate order exists and belongs to this user
  SELECT id, code, order_status, payment_status, delivery_method,
         customer, address, address_id, profile_id
  INTO v_order
  FROM orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  -- Check ownership (profile_id on the order)
  IF v_order.profile_id IS DISTINCT FROM p_profile_id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_owner');
  END IF;

  -- Must be cancelled
  IF v_order.order_status != 'cancelado' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_cancelled');
  END IF;

  -- Must have been cancelled by payment deadline/cutoff (not by customer)
  SELECT EXISTS(
    SELECT 1 FROM order_events e
    WHERE e.order_id = p_order_id
      AND e.type IN ('payment_deadline_expired', 'cutoff_no_payment', 'reconciliation_not_paid_cancelled')
  ) INTO v_eligible;

  IF NOT v_eligible THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_eligible_for_reorder');
  END IF;

  -- Read items (excluding removed ones)
  SELECT jsonb_agg(
    jsonb_build_object(
      'product_id', oi.product_id,
      'name', oi.name,
      'sku', oi.sku,
      'image', oi.image,
      'unit', oi.unit,
      'qty', oi.qty,
      'original_unit_price_centavos', oi.unit_price_centavos,
      'original_line_centavos', oi.line_centavos,
      'price_tier', oi.price_tier
    )
    ORDER BY oi.name
  )
  INTO v_items
  FROM order_items oi
  WHERE oi.order_id = p_order_id
    AND oi.removal_reason IS NULL;

  IF v_items IS NULL OR jsonb_array_length(v_items) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'no_items');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'original_order_id', p_order_id,
    'original_code', v_order.code,
    'delivery_method', v_order.delivery_method,
    'customer', v_order.customer,
    'address', v_order.address,
    'address_id', v_order.address_id,
    'items', v_items,
    'items_count', jsonb_array_length(v_items)
  );
END;
$$;

-- ============================================================================
-- 2. RPC: record_reorder — link the new order to the original
-- ============================================================================
-- Called by backend after creating the new order. Records the relationship
-- and logs an event on both orders.

CREATE OR REPLACE FUNCTION public.record_reorder(
  p_original_order_id uuid,
  p_new_order_id uuid,
  p_price_changes jsonb DEFAULT '[]'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  -- Log event on the original order
  INSERT INTO order_events (order_id, type, data)
  VALUES (
    p_original_order_id,
    'reorder_created',
    jsonb_build_object(
      'new_order_id', p_new_order_id,
      'price_changes', p_price_changes
    )
  );

  -- Log event on the new order
  INSERT INTO order_events (order_id, type, data)
  VALUES (
    p_new_order_id,
    'reorder_from',
    jsonb_build_object(
      'original_order_id', p_original_order_id
    )
  );

  RETURN jsonb_build_object('ok', true);
END;
$$;

-- ============================================================================
-- 3. Permissions
-- ============================================================================

REVOKE ALL ON FUNCTION public.prepare_reorder(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_reorder(uuid, uuid, jsonb) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.prepare_reorder(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_reorder(uuid, uuid, jsonb) TO service_role;

COMMIT;
