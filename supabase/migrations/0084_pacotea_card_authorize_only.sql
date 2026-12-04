-- ============================================================================
-- 0084: Pacote A — Card authorize-only flow
-- ============================================================================
-- Per spec correction B: "Capture happens when supplier accepts/closes the
-- official CCM PO. Void if supply fails before capture."
--
-- Credit card: authorize at payment time (hold funds), capture later.
-- Debit card: remains immediate capture (Cielo doesn't support auth-only debit).
--
-- Depends on: 0081 (payment cycle V2 flag), 0083 (payment attempts)
-- Gate: ccm_payment_cycle_v2_enabled (reuses existing flag, no new flag)
-- ============================================================================

-- 1. Extend payment_status to include 'autorizado'
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_payment_status_check
  CHECK (payment_status IN ('pendente', 'pago', 'negado', 'estornado', 'autorizado', 'expirado'));

-- 2. New columns for card authorization lifecycle
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS card_authorized_at timestamptz,
  ADD COLUMN IF NOT EXISTS card_captured_at  timestamptz;

COMMENT ON COLUMN public.orders.card_authorized_at IS
  'When the card authorization (hold) was obtained from Cielo.';
COMMENT ON COLUMN public.orders.card_captured_at IS
  'When the card capture was confirmed (funds transferred). NULL = not yet captured.';

-- 3. Index for orders awaiting capture
CREATE INDEX IF NOT EXISTS idx_orders_awaiting_capture
  ON public.orders (id)
  WHERE payment_status = 'autorizado';

-- ============================================================================
-- 4. RPC: confirm_card_authorized — called by backend after Cielo returns
--    status 1 (Authorized). Promotes order like confirmarPedidoPago but sets
--    payment_status = 'autorizado' instead of 'pago'.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.confirm_card_authorized(
  p_order_id uuid,
  p_cielo_payment_id text,
  p_amount_centavos int
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
BEGIN
  IF NOT public.is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'flag_off');
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.payment_status = 'autorizado' THEN
    RETURN jsonb_build_object('ok', true, 'already', true);
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', true, 'already', true);
  END IF;

  IF v_order.order_status NOT IN ('aguardando-pagamento', 'aguardando-confirmacao') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_order_status');
  END IF;

  UPDATE public.orders SET
    payment_status = 'autorizado',
    payment_method = COALESCE(payment_method, 'cartao-credito'),
    cielo_payment_id = p_cielo_payment_id,
    card_amount_centavos = p_amount_centavos,
    card_authorized_at = now(),
    order_status = CASE
      WHEN order_status = 'aguardando-pagamento' THEN 'em-separacao'
      ELSE order_status
    END
  WHERE id = p_order_id;

  INSERT INTO public.order_events (order_id, type, data, actor_kind)
  VALUES (
    p_order_id,
    'cartao-autorizado',
    jsonb_build_object(
      'cielo_payment_id', p_cielo_payment_id,
      'amount_centavos', p_amount_centavos
    ),
    'system'
  );

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_card_authorized(uuid, text, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_card_authorized(uuid, text, int) FROM anon;
REVOKE ALL ON FUNCTION public.confirm_card_authorized(uuid, text, int) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_card_authorized(uuid, text, int) TO service_role;

-- ============================================================================
-- 5. RPC: capture_card_payment — called by backend after successful Cielo
--    capture. Transitions payment_status from 'autorizado' to 'pago'.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.capture_card_payment(
  p_order_id uuid,
  p_actor_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.payment_status = 'pago' THEN
    RETURN jsonb_build_object('ok', true, 'already', true);
  END IF;

  IF v_order.payment_status <> 'autorizado' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_authorized',
      'current_status', v_order.payment_status);
  END IF;

  UPDATE public.orders SET
    payment_status = 'pago',
    paid_at = now(),
    card_captured_at = now()
  WHERE id = p_order_id;

  INSERT INTO public.order_events (order_id, type, data, actor_kind, actor_id)
  VALUES (
    p_order_id,
    'cartao-capturado',
    jsonb_build_object(
      'cielo_payment_id', v_order.cielo_payment_id,
      'amount_centavos', COALESCE(v_order.card_amount_centavos, v_order.total_centavos)
    ),
    CASE WHEN p_actor_id IS NOT NULL THEN 'admin' ELSE 'system' END,
    p_actor_id
  );

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.capture_card_payment(uuid, uuid) TO service_role;

-- ============================================================================
-- 6. RPC: void_card_authorization — called by backend after successful Cielo
--    void. Releases the hold and cancels the order.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.void_card_authorization(
  p_order_id uuid,
  p_reason text DEFAULT 'supply_failed',
  p_actor_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.payment_status <> 'autorizado' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_authorized',
      'current_status', v_order.payment_status);
  END IF;

  UPDATE public.orders SET
    payment_status = 'negado',
    order_status = 'cancelado',
    card_authorized_at = card_authorized_at  -- preserve original auth time
  WHERE id = p_order_id;

  INSERT INTO public.order_events (order_id, type, data, actor_kind, actor_id)
  VALUES (
    p_order_id,
    'cartao-cancelado',
    jsonb_build_object(
      'cielo_payment_id', v_order.cielo_payment_id,
      'reason', p_reason,
      'amount_centavos', COALESCE(v_order.card_amount_centavos, v_order.total_centavos)
    ),
    CASE WHEN p_actor_id IS NOT NULL THEN 'admin' ELSE 'system' END,
    p_actor_id
  );

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.void_card_authorization(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.void_card_authorization(uuid, text, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.void_card_authorization(uuid, text, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.void_card_authorization(uuid, text, uuid) TO service_role;

-- ============================================================================
-- 7. RPC: check_po_capture_readiness — checks if ALL official POs for an
--    order are fulfilled (received). If so, signals capture is ready.
--    Read-only: does NOT perform the capture itself (backend does via Cielo API).
-- ============================================================================
CREATE OR REPLACE FUNCTION public.check_po_capture_readiness(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_total_pos int;
  v_received_pos int;
  v_cancelled_pos int;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.payment_status <> 'autorizado' THEN
    RETURN jsonb_build_object('ok', false, 'ready', false,
      'reason', 'not_authorized');
  END IF;

  -- "Fulfilled" = PO sent/received/partial (supplier committed).
  -- Per correction B: capture when supplier accepts/closes the PO.
  -- PO "sent" = CCM decided to proceed, supplier already confirmed via request.
  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE status IN ('sent', 'received', 'partial')),
    COUNT(*) FILTER (WHERE status = 'cancelled')
  INTO v_total_pos, v_received_pos, v_cancelled_pos
  FROM public.supplier_purchase_orders
  WHERE source_request_id IN (
    SELECT id FROM public.supplier_requests WHERE order_id = p_order_id
  );

  IF v_total_pos = 0 THEN
    RETURN jsonb_build_object('ok', true, 'ready', false,
      'reason', 'no_pos');
  END IF;

  -- All POs cancelled = void scenario
  IF v_cancelled_pos = v_total_pos THEN
    RETURN jsonb_build_object('ok', true, 'ready', false,
      'reason', 'all_cancelled', 'should_void', true);
  END IF;

  -- All non-cancelled POs fulfilled (sent/received/partial) = capture ready
  IF v_received_pos + v_cancelled_pos = v_total_pos THEN
    RETURN jsonb_build_object('ok', true, 'ready', true,
      'total_pos', v_total_pos,
      'fulfilled', v_received_pos,
      'cancelled', v_cancelled_pos);
  END IF;

  RETURN jsonb_build_object('ok', true, 'ready', false,
    'reason', 'pending_pos',
    'total_pos', v_total_pos,
    'fulfilled', v_received_pos,
    'cancelled', v_cancelled_pos);
END;
$$;

REVOKE ALL ON FUNCTION public.check_po_capture_readiness(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_po_capture_readiness(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.check_po_capture_readiness(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.check_po_capture_readiness(uuid) TO service_role;

-- ============================================================================
-- 8. Trigger: auto-check capture readiness when PO status changes to 'received'
--    Inserts a notification into outbox so backend can process capture.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_po_status_capture_check()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order_id uuid;
  v_readiness jsonb;
BEGIN
  IF NOT public.is_ccm_payment_cycle_v2_enabled() THEN
    RETURN NEW;
  END IF;

  IF NEW.status NOT IN ('sent', 'received', 'partial', 'cancelled') THEN
    RETURN NEW;
  END IF;

  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  -- Find the order for this PO
  SELECT sr.order_id INTO v_order_id
  FROM public.supplier_requests sr
  WHERE sr.id = NEW.source_request_id;

  IF v_order_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_readiness := public.check_po_capture_readiness(v_order_id);

  IF (v_readiness->>'ready')::boolean = true THEN
    INSERT INTO public.order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      v_order_id,
      'capture_card_ready',
      'system',
      'backend',
      v_readiness,
      v_order_id || ':capture_card_ready:' || NEW.id
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  IF (v_readiness->>'should_void')::boolean = true THEN
    INSERT INTO public.order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    )
    VALUES (
      v_order_id,
      'void_card_ready',
      'system',
      'backend',
      v_readiness,
      v_order_id || ':void_card_ready:' || NEW.id
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_po_capture_check ON public.supplier_purchase_orders;
CREATE TRIGGER trg_po_capture_check
  AFTER UPDATE OF status ON public.supplier_purchase_orders
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_po_status_capture_check();

-- ============================================================================
-- 9. Update create_official_pos_from_requests to accept 'autorizado' too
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
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao encontrado.');
  END IF;

  -- G9: only after payment (pago) or card authorization (autorizado)
  IF v_order.payment_status NOT IN ('pago', 'autorizado') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido nao esta pago ou autorizado.');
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
        v_line.quantity_requested,
        v_line.unit_cost_centavos,
        v_line.quantity_requested * v_line.unit_cost_centavos,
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

-- ============================================================================
-- 10. Comments
-- ============================================================================
COMMENT ON FUNCTION public.confirm_card_authorized(uuid, text, int) IS
  'Pacote A: marks order as card-authorized (hold placed, not captured). Promotes to em-separacao.';

COMMENT ON FUNCTION public.capture_card_payment(uuid, uuid) IS
  'Pacote A: marks authorized card as captured (pago). Called after Cielo capture succeeds.';

COMMENT ON FUNCTION public.void_card_authorization(uuid, text, uuid) IS
  'Pacote A: voids card authorization. Supply failed before capture; cancels order.';

COMMENT ON FUNCTION public.check_po_capture_readiness(uuid) IS
  'Pacote A: checks if all POs for an order are fulfilled. Signals capture/void readiness.';

-- ============================================================================
-- 11. Safety cron: void stale card authorizations
-- ============================================================================
-- Cielo auto-voids credit card auths after ~5 days. This cron proactively
-- voids and cancels orders with authorizations older than 4 days (configurable)
-- to keep our state consistent.

INSERT INTO public.ccm_configs (key, scope, value)
VALUES ('card_auth_max_age_hours', 'global', '96'::jsonb)
ON CONFLICT (scope, key) DO NOTHING;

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
    (SELECT (value #>> '{}')::int FROM ccm_configs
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

REVOKE ALL ON FUNCTION public.check_stale_card_authorizations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.check_stale_card_authorizations() TO service_role;

SELECT cron.schedule(
  'check-stale-card-authorizations',
  '*/15 * * * *',
  $$SELECT public.check_stale_card_authorizations()$$
);

COMMENT ON FUNCTION public.check_stale_card_authorizations() IS
  'Pacote A: safety net — enqueues void for card authorizations older than max_age_hours (default 96h).';
