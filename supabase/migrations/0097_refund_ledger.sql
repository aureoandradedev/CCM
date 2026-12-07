-- ============================================================================
-- 0097: Pacote C — Refund Ledger
-- ============================================================================
--
-- Implements:
--   1. refunds table (append-only ledger)
--   2. Indexes + partial unique index for serialization (one active per payment)
--   3. compute_refund_due(order_id) — obligation detection
--   4. auto_detect_refund_due(order_id) — defensive auto-detection
--   5. claim_refund() — create refund obligation
--   6. mark_refund_processing/completed/failed/uncertain — state machine
--   7. reconcile_refund() — Cielo reconciliation
--   8. CREATE OR REPLACE capture_card_payment — adds auto_detect after capture
--   9. CREATE OR REPLACE confirm_supplier_request_v2 — adds auto_detect after confirmation
--  10. pg_cron jobs — enqueue outbox events for backend processing
--  11. RLS policies
--
-- CRITICAL INVARIANT (v7):
--   amount_effectively_paid for card = card_captured_amount_centavos (NEVER authorized)
--   amount_effectively_paid for Pix = total_centavos when payment_status = 'pago'
--   refund_due = amount_effectively_paid - final_customer_payable - refund_reserved
--   Auth R$100, Capture R$80, Payable R$80 → ZERO refund
--   Auth R$100, Capture R$100, Payable drops to R$80 → refund R$20
--   Failed refunds do NOT count as reserved
--
-- Dependencies: 0096 (compute_final_customer_payable, capture_card_payment),
--               0080 (confirm_supplier_request_v2), 0081 (payment_attempts)
-- ============================================================================

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Table: refunds
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.refunds (
  id                              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                        uuid NOT NULL REFERENCES public.orders(id),
  payment_attempt_id              uuid REFERENCES public.payment_attempts(id),
  provider_payment_id             text,

  -- Ordering
  seq                             int NOT NULL,

  -- Source tracking
  source_type                     text NOT NULL,
  source_id                       text,
  source_idempotency_key          text NOT NULL,

  -- Amount
  amount_centavos                 int NOT NULL,

  -- State machine
  status                          text NOT NULL DEFAULT 'requested',

  -- Timestamps
  requested_at                    timestamptz NOT NULL DEFAULT now(),
  processing_at                   timestamptz,
  completed_at                    timestamptz,
  failed_at                       timestamptz,
  uncertain_at                    timestamptz,
  reconciled_at                   timestamptz,

  -- Provider data
  provider_refund_id              text,
  provider_voided_before_centavos int,
  provider_expected_after_centavos int,

  -- Error/reconciliation
  error_detail                    text,
  reconciliation_data             jsonb,
  notes                           text,

  -- Constraints
  CONSTRAINT refunds_status_check
    CHECK (status IN ('requested', 'processing', 'completed', 'failed', 'uncertain', 'reconciled')),
  CONSTRAINT refunds_source_type_check
    CHECK (source_type IN ('supplier_reduction', 'manual', 'overpayment', 'partial_capture_excess')),
  CONSTRAINT refunds_amount_positive
    CHECK (amount_centavos > 0),
  CONSTRAINT refunds_seq_positive
    CHECK (seq > 0),
  CONSTRAINT refunds_source_idempotency_unique
    UNIQUE (source_idempotency_key)
);

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. Indexes
-- ═══════════════════════════════════════════════════════════════════════════

CREATE INDEX IF NOT EXISTS idx_refunds_order_id
  ON public.refunds (order_id);

CREATE INDEX IF NOT EXISTS idx_refunds_status
  ON public.refunds (status)
  WHERE status IN ('requested', 'processing', 'uncertain');

-- CRITICAL: Structural TOCTOU race prevention.
-- At most ONE refund per provider_payment_id can be in an active state.
-- Workers that try to process a second refund for the same payment will
-- fail on this index, not on a COUNT check that could race.
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_one_active_per_payment
  ON public.refunds (provider_payment_id)
  WHERE status IN ('processing', 'uncertain');

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. compute_refund_due(p_order_id uuid)
-- ═══════════════════════════════════════════════════════════════════════════
-- Pure detection: returns how much refund is owed.
-- Does NOT create any rows or side effects.

CREATE OR REPLACE FUNCTION public.compute_refund_due(p_order_id uuid)
RETURNS int
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_amount_effectively_paid int;
  v_final_payable int;
  v_refund_reserved int;
  v_refund_due int;
BEGIN
  SELECT payment_status, payment_method,
         card_captured_amount_centavos, card_amount_centavos,
         total_centavos
  INTO v_order
  FROM orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- Determine amount effectively paid
  IF v_order.payment_method ~ '^cartao-(credito|debito)$' THEN
    -- Card: ONLY captured amount is real money (v7 invariant)
    v_amount_effectively_paid := v_order.card_captured_amount_centavos;
    IF v_amount_effectively_paid IS NULL THEN
      RETURN 0;
    END IF;
  ELSIF v_order.payment_method = 'pix' THEN
    IF v_order.payment_status = 'pago' THEN
      v_amount_effectively_paid := v_order.total_centavos;
    ELSE
      RETURN 0;
    END IF;
  ELSE
    RETURN 0;
  END IF;

  -- Final customer payable (canonical calculation from 0096)
  v_final_payable := compute_final_customer_payable(p_order_id);

  -- Already reserved refunds (all non-failed)
  SELECT COALESCE(SUM(amount_centavos), 0) INTO v_refund_reserved
  FROM refunds
  WHERE order_id = p_order_id
    AND status NOT IN ('failed');

  v_refund_due := v_amount_effectively_paid - v_final_payable - v_refund_reserved;

  RETURN GREATEST(v_refund_due, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.compute_refund_due(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.compute_refund_due(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.compute_refund_due(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.compute_refund_due(uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. auto_detect_refund_due(p_order_id uuid)
-- ═══════════════════════════════════════════════════════════════════════════
-- Defensive: always safe to call. Returns 0 when no refund needed.
-- If refund_due > 0, creates a refund request via claim_refund.

CREATE OR REPLACE FUNCTION public.auto_detect_refund_due(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_due int;
  v_order record;
  v_source_type text;
  v_source_id text;
  v_result jsonb;
BEGIN
  v_due := compute_refund_due(p_order_id);

  IF v_due <= 0 THEN
    RETURN jsonb_build_object('ok', true, 'refund_due', 0, 'action', 'none');
  END IF;

  -- Determine source type heuristically
  SELECT payment_status, payment_method, card_captured_amount_centavos
  INTO v_order
  FROM orders
  WHERE id = p_order_id;

  v_source_type := 'supplier_reduction';
  v_source_id := NULL;

  v_result := claim_refund(
    p_order_id := p_order_id,
    p_amount_centavos := v_due,
    p_source_type := v_source_type,
    p_source_id := v_source_id,
    p_source_idempotency_key := p_order_id || ':auto_detect:' || v_due || ':' || extract(epoch from now())::bigint
  );

  RETURN jsonb_build_object(
    'ok', true,
    'refund_due', v_due,
    'action', 'claimed',
    'claim_result', v_result
  );
END;
$$;

REVOKE ALL ON FUNCTION public.auto_detect_refund_due(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auto_detect_refund_due(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.auto_detect_refund_due(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.auto_detect_refund_due(uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. claim_refund() — create refund obligation
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.claim_refund(
  p_order_id uuid,
  p_amount_centavos int,
  p_source_type text,
  p_source_id text DEFAULT NULL,
  p_source_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_payment_attempt record;
  v_next_seq int;
  v_refund_id uuid;
  v_idem_key text;
BEGIN
  -- Validate amount
  IF p_amount_centavos IS NULL OR p_amount_centavos <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_amount');
  END IF;

  -- Lock and load order
  SELECT * INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  -- Must be paid
  IF v_order.payment_status NOT IN ('pago', 'estornado') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_paid',
      'current_status', v_order.payment_status);
  END IF;

  -- Find the payment attempt for provider data
  SELECT * INTO v_payment_attempt
  FROM payment_attempts
  WHERE order_id = p_order_id AND status = 'completed'
  ORDER BY captured_at DESC NULLS LAST, paid_at DESC NULLS LAST
  LIMIT 1;

  -- Next sequence number
  SELECT COALESCE(MAX(seq), 0) + 1 INTO v_next_seq
  FROM refunds
  WHERE order_id = p_order_id;

  -- Build idempotency key
  v_idem_key := COALESCE(p_source_idempotency_key,
    p_order_id || ':' || p_source_type || ':' || COALESCE(p_source_id, 'auto') || ':' || v_next_seq);

  -- Insert refund row (idempotent)
  INSERT INTO refunds (
    order_id, payment_attempt_id, provider_payment_id,
    seq, source_type, source_id, source_idempotency_key,
    amount_centavos, status
  ) VALUES (
    p_order_id,
    v_payment_attempt.id,
    COALESCE(v_payment_attempt.provider_payment_id, v_order.cielo_payment_id),
    v_next_seq,
    p_source_type,
    p_source_id,
    v_idem_key,
    p_amount_centavos,
    'requested'
  )
  ON CONFLICT (source_idempotency_key) DO NOTHING
  RETURNING id INTO v_refund_id;

  IF v_refund_id IS NULL THEN
    -- Idempotent hit
    SELECT id INTO v_refund_id FROM refunds WHERE source_idempotency_key = v_idem_key;
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'refund_id', v_refund_id);
  END IF;

  -- Audit event
  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'refund_requested', jsonb_build_object(
    'refund_id', v_refund_id,
    'amount_centavos', p_amount_centavos,
    'source_type', p_source_type,
    'source_id', p_source_id,
    'seq', v_next_seq
  ), 'system');

  -- Outbox: for backend to process
  INSERT INTO order_notification_outbox (
    order_id, event_type, recipient_type, payload, idempotency_key
  ) VALUES (
    p_order_id, 'refund_requested', 'system',
    jsonb_build_object(
      'refund_id', v_refund_id,
      'amount_centavos', p_amount_centavos,
      'provider_payment_id', COALESCE(v_payment_attempt.provider_payment_id, v_order.cielo_payment_id),
      'payment_method', v_order.payment_method
    ),
    p_order_id || ':refund_requested:' || v_refund_id
  ) ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN jsonb_build_object(
    'ok', true,
    'refund_id', v_refund_id,
    'seq', v_next_seq,
    'amount_centavos', p_amount_centavos
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_refund(uuid, int, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_refund(uuid, int, text, text, text) FROM anon;
REVOKE ALL ON FUNCTION public.claim_refund(uuid, int, text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.claim_refund(uuid, int, text, text, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. State machine RPCs
-- ═══════════════════════════════════════════════════════════════════════════

-- 6a. mark_refund_processing
CREATE OR REPLACE FUNCTION public.mark_refund_processing(
  p_refund_id uuid,
  p_provider_voided_before int DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status <> 'requested' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_transition',
      'current_status', v_refund.status, 'expected', 'requested');
  END IF;

  UPDATE refunds SET
    status = 'processing',
    processing_at = now(),
    provider_voided_before_centavos = p_provider_voided_before,
    provider_expected_after_centavos = CASE
      WHEN p_provider_voided_before IS NOT NULL
      THEN p_provider_voided_before + v_refund.amount_centavos
      ELSE NULL
    END
  WHERE id = p_refund_id;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_processing', jsonb_build_object(
    'refund_id', p_refund_id,
    'amount_centavos', v_refund.amount_centavos,
    'voided_before', p_provider_voided_before
  ), 'system');

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_refund_processing(uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_refund_processing(uuid, int) TO service_role;

-- 6b. mark_refund_completed
CREATE OR REPLACE FUNCTION public.mark_refund_completed(
  p_refund_id uuid,
  p_provider_refund_id text DEFAULT NULL,
  p_provider_data jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status NOT IN ('processing', 'uncertain') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_transition',
      'current_status', v_refund.status);
  END IF;

  UPDATE refunds SET
    status = 'completed',
    completed_at = now(),
    provider_refund_id = COALESCE(p_provider_refund_id, provider_refund_id),
    reconciliation_data = COALESCE(p_provider_data, reconciliation_data)
  WHERE id = p_refund_id;

  -- Update order refund_status
  UPDATE orders SET
    refund_status = 'estornado',
    refund_confirmed_at = now()
  WHERE id = v_refund.order_id;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_completed', jsonb_build_object(
    'refund_id', p_refund_id,
    'amount_centavos', v_refund.amount_centavos,
    'provider_refund_id', p_provider_refund_id
  ), 'system');

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_refund_completed(uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_refund_completed(uuid, text, jsonb) TO service_role;

-- 6c. mark_refund_failed
CREATE OR REPLACE FUNCTION public.mark_refund_failed(
  p_refund_id uuid,
  p_error text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status NOT IN ('requested', 'processing') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_transition',
      'current_status', v_refund.status);
  END IF;

  UPDATE refunds SET
    status = 'failed',
    failed_at = now(),
    error_detail = p_error
  WHERE id = p_refund_id;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_failed', jsonb_build_object(
    'refund_id', p_refund_id,
    'amount_centavos', v_refund.amount_centavos,
    'error', p_error
  ), 'system');

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_refund_failed(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_refund_failed(uuid, text) TO service_role;

-- 6d. mark_refund_uncertain
CREATE OR REPLACE FUNCTION public.mark_refund_uncertain(
  p_refund_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status <> 'processing' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_transition',
      'current_status', v_refund.status);
  END IF;

  UPDATE refunds SET
    status = 'uncertain',
    uncertain_at = now(),
    notes = COALESCE(p_reason, notes)
  WHERE id = p_refund_id;

  -- Outbox for reconciliation
  INSERT INTO order_notification_outbox (
    order_id, event_type, recipient_type, payload, idempotency_key
  ) VALUES (
    v_refund.order_id, 'refund_reconciliation_required', 'system',
    jsonb_build_object(
      'refund_id', p_refund_id,
      'amount_centavos', v_refund.amount_centavos,
      'provider_payment_id', v_refund.provider_payment_id,
      'reason', p_reason
    ),
    v_refund.order_id || ':refund_reconciliation:' || p_refund_id
  ) ON CONFLICT (idempotency_key) DO NOTHING;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_uncertain', jsonb_build_object(
    'refund_id', p_refund_id,
    'amount_centavos', v_refund.amount_centavos,
    'reason', p_reason
  ), 'system');

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_refund_uncertain(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mark_refund_uncertain(uuid, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. reconcile_refund — Cielo VoidedAmount reconciliation
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.reconcile_refund(
  p_refund_id uuid,
  p_actual_voided_amount int,
  p_provider_data jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_refund record;
  v_expected int;
  v_match boolean;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status NOT IN ('uncertain', 'processing') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_transition',
      'current_status', v_refund.status);
  END IF;

  v_expected := v_refund.provider_expected_after_centavos;
  v_match := (v_expected IS NOT NULL AND p_actual_voided_amount >= v_expected);

  UPDATE refunds SET
    status = CASE WHEN v_match THEN 'reconciled' ELSE 'failed' END,
    reconciled_at = CASE WHEN v_match THEN now() ELSE NULL END,
    failed_at = CASE WHEN NOT v_match THEN now() ELSE NULL END,
    reconciliation_data = COALESCE(p_provider_data, '{}')::jsonb || jsonb_build_object(
      'actual_voided_amount', p_actual_voided_amount,
      'expected_voided_amount', v_expected,
      'match', v_match
    ),
    error_detail = CASE WHEN NOT v_match THEN
      'Reconciliation mismatch: expected ' || COALESCE(v_expected::text, 'NULL') ||
      ' but got ' || p_actual_voided_amount
    ELSE error_detail END
  WHERE id = p_refund_id;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id,
    CASE WHEN v_match THEN 'refund_reconciled' ELSE 'refund_reconciliation_failed' END,
    jsonb_build_object(
      'refund_id', p_refund_id,
      'amount_centavos', v_refund.amount_centavos,
      'actual_voided', p_actual_voided_amount,
      'expected_voided', v_expected,
      'match', v_match
    ), 'system');

  IF v_match THEN
    UPDATE orders SET
      refund_status = 'estornado',
      refund_confirmed_at = now()
    WHERE id = v_refund.order_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'match', v_match,
    'final_status', CASE WHEN v_match THEN 'reconciled' ELSE 'failed' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_refund(uuid, int, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconcile_refund(uuid, int, jsonb) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. CREATE OR REPLACE: capture_card_payment (adds auto_detect)
-- ═══════════════════════════════════════════════════════════════════════════
-- Overrides 0096 version. Same logic + auto_detect_refund_due after capture.

CREATE OR REPLACE FUNCTION public.capture_card_payment(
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
  v_detect_result jsonb;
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

  -- Cap at final customer payable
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

  -- Auto-detect refund obligation (defensive: returns 0 if none)
  v_detect_result := auto_detect_refund_due(p_order_id);

  RETURN jsonb_build_object(
    'ok', true,
    'captured_amount', v_actual_capture,
    'final_payable', v_final_payable,
    'refund_detect', v_detect_result
  );
END;
$$;

-- ACLs already set by 0096 (same signature)

-- ═══════════════════════════════════════════════════════════════════════════
-- 9. CREATE OR REPLACE: confirm_supplier_request_v2 (adds auto_detect)
-- ═══════════════════════════════════════════════════════════════════════════
-- Overrides 0080 version. Same logic + auto_detect_refund_due after
-- confirmation when order is already paid.

CREATE OR REPLACE FUNCTION public.confirm_supplier_request_v2(
  p_request_id      uuid,
  p_supplier_id     text,
  p_confirmations   jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_flag boolean;
  v_req record;
  v_caller_id uuid;
  v_caller_role text;
  v_conf jsonb;
  v_line record;
  v_oi record;
  v_all_confirmed boolean := true;
  v_has_partial boolean := false;
  v_has_divergence boolean := false;
  v_has_review boolean := false;
  v_has_unavailable boolean := false;
  v_final_status text;
  v_updated int := 0;
  v_has_adjustments boolean := false;
  v_total_claimed int := 0;
  v_handoff_result jsonb;
  v_already_claimed int;
  v_remaining int;
  v_to_claim int;
  v_idem_key text;
  v_backup_timeout_min int;
  v_payment_status text;
  v_detect_result jsonb;
BEGIN
  -- 1. Feature flag dispatch
  v_flag := is_ccm_supplier_backup_enabled();
  IF NOT v_flag THEN
    RETURN confirm_supplier_request(p_request_id, p_supplier_id, p_confirmations);
  END IF;

  -- === V2 path (flag ON) ===

  v_caller_id := auth.uid();
  v_caller_role := current_setting('request.jwt.claim.role', true);

  -- 2. Load and lock request
  SELECT * INTO v_req FROM supplier_requests
    WHERE id = p_request_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Solicitacao nao encontrada.');
  END IF;

  -- Ownership check
  IF v_caller_role <> 'service_role' THEN
    IF NOT owns_supplier(v_req.supplier_id) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Acesso negado.');
    END IF;
  END IF;

  IF v_req.status = 'cancelado' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Solicitacao cancelada.');
  END IF;

  IF v_req.status NOT IN ('aguardando_confirmacao', 'confirmado_parcial') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Esta solicitacao ja foi respondida.');
  END IF;

  -- 3. Process each confirmation line
  FOR v_conf IN SELECT * FROM jsonb_array_elements(p_confirmations)
  LOOP
    SELECT * INTO v_line FROM supplier_request_lines
      WHERE id = (v_conf->>'line_id')::uuid
        AND supplier_request_id = p_request_id
      FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Linha nao encontrada: ' || (v_conf->>'line_id'));
    END IF;

    -- Update line confirmation data
    UPDATE supplier_request_lines SET
      quantity_confirmed = (v_conf->>'qty_confirmed')::int,
      status = v_conf->>'status',
      cost_confirmed_centavos = CASE
        WHEN v_conf->>'cost_confirmed_centavos' IS NOT NULL
        THEN (v_conf->>'cost_confirmed_centavos')::int
        ELSE cost_confirmed_centavos
      END,
      notes = COALESCE(v_conf->>'notes', notes)
    WHERE id = v_line.id;

    v_updated := v_updated + 1;

    -- Feed confirmation into order_items (legacy compatibility)
    UPDATE order_items SET
      qty_confirmed = (v_conf->>'qty_confirmed')::int,
      removal_reason = CASE
        WHEN v_conf->>'status' = 'indisponivel' THEN 'Fornecedor: indisponível'
        ELSE removal_reason
      END
    WHERE id = v_line.order_item_id;

    -- 4. Create claim for confirmed quantity (V2 addition)
    IF (v_conf->>'qty_confirmed')::int > 0 THEN
      SELECT * INTO v_oi FROM order_items
        WHERE id = v_line.order_item_id FOR UPDATE;

      IF v_oi.residual_qty IS NULL THEN
        IF v_line.quantity_requested IS NULL OR v_line.quantity_requested <= 0 THEN
          RETURN jsonb_build_object('ok', false, 'error',
            'Cannot determine supplier portion: quantity_requested is null/zero for line ' || v_line.id);
        END IF;
        UPDATE order_items SET residual_qty = v_line.quantity_requested
        WHERE id = v_oi.id;
        v_oi.residual_qty := v_line.quantity_requested;
      END IF;

      IF v_oi.residual_qty IS NOT NULL AND v_oi.residual_qty > 0 THEN
        SELECT COALESCE(SUM(qty_claimed), 0) INTO v_already_claimed
        FROM supplier_item_claims
        WHERE order_item_id = v_oi.id AND claim_status = 'confirmed';

        v_remaining := v_oi.residual_qty - v_already_claimed;
        v_to_claim := LEAST((v_conf->>'qty_confirmed')::int, v_remaining);

        IF v_to_claim > 0 THEN
          v_idem_key := v_line.id || ':claim:' || v_req.supplier_id;

          INSERT INTO supplier_item_claims (
            order_id, order_item_id, supplier_request_id,
            supplier_request_line_id, supplier_id,
            qty_claimed, claim_status, idempotency_key
          ) VALUES (
            v_req.order_id, v_oi.id, p_request_id,
            v_line.id, v_req.supplier_id,
            v_to_claim, 'confirmed', v_idem_key
          ) ON CONFLICT (idempotency_key) DO NOTHING;

          IF FOUND THEN
            v_total_claimed := v_total_claimed + v_to_claim;
          END IF;
        END IF;
      END IF;
    END IF;

    -- Track adjustments
    IF (v_conf->>'qty_confirmed')::int <> v_line.quantity_requested THEN
      v_has_adjustments := true;
    END IF;

    -- Track status composition
    CASE v_conf->>'status'
      WHEN 'confirmado' THEN NULL;
      WHEN 'confirmado_parcial' THEN v_has_partial := true; v_all_confirmed := false;
      WHEN 'indisponivel' THEN
        v_has_unavailable := true; v_has_partial := true; v_all_confirmed := false;
      WHEN 'divergencia_quantidade' THEN v_has_divergence := true; v_all_confirmed := false;
      WHEN 'divergencia_custo' THEN v_has_divergence := true; v_all_confirmed := false;
      WHEN 'revisao_necessaria' THEN v_has_review := true; v_all_confirmed := false;
      ELSE v_all_confirmed := false;
    END CASE;
  END LOOP;

  -- 5. Determine request-level status
  IF v_has_review THEN
    v_final_status := 'revisao_necessaria';
  ELSIF v_has_divergence THEN
    v_final_status := 'divergencia';
  ELSIF v_has_partial THEN
    v_final_status := 'confirmado_parcial';
  ELSIF v_all_confirmed THEN
    v_final_status := 'confirmado';
  ELSE
    v_final_status := 'divergencia';
  END IF;

  -- 6. Update request
  UPDATE supplier_requests SET
    status = v_final_status,
    responded_at = now(),
    responded_by = COALESCE(v_caller_id, responded_by)
  WHERE id = p_request_id;

  -- 7. Event: confirmation_claimed
  INSERT INTO order_events (order_id, type, data, actor_kind, actor_id)
  VALUES (
    v_req.order_id,
    'supplier_confirmation_claimed',
    jsonb_build_object(
      'request_id', p_request_id,
      'supplier_id', v_req.supplier_id,
      'role', v_req.role,
      'status', v_final_status,
      'items_updated', v_updated,
      'total_claimed', v_total_claimed,
      'has_adjustments', v_has_adjustments,
      'has_unavailable', v_has_unavailable
    ),
    CASE WHEN v_caller_role = 'service_role' THEN 'system' ELSE 'supplier' END,
    v_caller_id
  );

  -- 8. Outbox: request respondida
  INSERT INTO order_notification_outbox (
    order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
  ) VALUES (
    v_req.order_id, 'request_respondida', 'supplier', v_req.supplier_id,
    jsonb_build_object('request_id', p_request_id, 'status', v_final_status,
      'total_claimed', v_total_claimed),
    v_req.order_id || ':request_respondida_v2:' || v_req.supplier_id || ':' || p_request_id
  ) ON CONFLICT (idempotency_key) DO NOTHING;

  -- 9. Handle "não tenho" lines — immediate handoff for winner before handoff
  IF v_has_unavailable AND v_req.role = 'vencedor' AND v_req.handoff_at IS NULL THEN
    v_handoff_result := create_backup_request(p_winner_request_id := v_req.id);

    IF (v_handoff_result->>'ok')::boolean
       AND v_handoff_result->>'backup_request_id' IS NOT NULL
       AND NOT COALESCE((v_handoff_result->>'idempotent')::boolean, false)
    THEN
      SELECT (value::text)::int INTO v_backup_timeout_min
      FROM ccm_configs
      WHERE key = 'backup_timeout_minutes' AND scope = 'global';

      UPDATE supplier_requests
      SET expires_at = now() + (COALESCE(v_backup_timeout_min, 30) * interval '1 minute')
      WHERE id = (v_handoff_result->>'backup_request_id')::uuid;
    ELSIF NOT COALESCE((v_handoff_result->>'ok')::boolean, false) THEN
      PERFORM escalate_to_team(
        p_request_id := v_req.id,
        p_reason := 'Winner indisponivel sem fornecedor reserva'
      );
    END IF;
  ELSIF v_has_unavailable AND v_req.role = 'reserva' THEN
    IF EXISTS (
      SELECT 1 FROM supplier_request_lines srl
        JOIN order_items oi ON oi.id = srl.order_item_id
      WHERE srl.supplier_request_id = v_req.id
        AND oi.residual_qty IS NOT NULL
        AND oi.residual_qty > 0
        AND COALESCE(
          (SELECT SUM(sic.qty_claimed) FROM supplier_item_claims sic
           WHERE sic.order_item_id = oi.id AND sic.claim_status = 'confirmed'),
          0
        ) < oi.residual_qty
    ) THEN
      PERFORM escalate_to_team(
        p_request_id := v_req.id,
        p_reason := 'Backup indisponivel com residual pendente'
      );
    END IF;
  END IF;

  -- 10. Divergence outbox (for customer notification)
  IF v_final_status IN ('divergencia', 'confirmado_parcial', 'revisao_necessaria') THEN
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
    ) VALUES (
      v_req.order_id, 'divergencia_fornecedor', 'customer',
      COALESCE((SELECT profile_id::text FROM orders WHERE id = v_req.order_id), 'guest'),
      jsonb_build_object('request_id', p_request_id, 'supplier_id', v_req.supplier_id,
        'status', v_final_status),
      v_req.order_id || ':divergencia_v2:' || v_req.supplier_id || ':' || p_request_id
    ) ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  -- 11. Check if ALL items for the order are fully resolved → completion event
  IF NOT EXISTS (
    SELECT 1 FROM order_items oi
    WHERE oi.order_id = v_req.order_id
      AND oi.residual_qty IS NOT NULL
      AND oi.residual_qty > 0
      AND COALESCE(
        (SELECT SUM(sic.qty_claimed) FROM supplier_item_claims sic
         WHERE sic.order_item_id = oi.id AND sic.claim_status = 'confirmed'),
        0
      ) < oi.residual_qty
  ) AND EXISTS (
    SELECT 1 FROM order_items oi
    WHERE oi.order_id = v_req.order_id AND oi.residual_qty IS NOT NULL
  ) THEN
    INSERT INTO order_events (order_id, type, data, actor_kind)
    VALUES (v_req.order_id, 'supplier_confirmation_completed', jsonb_build_object(
      'final_request_id', p_request_id,
      'final_supplier_id', v_req.supplier_id
    ), 'system');
  END IF;

  -- 12. Auto-detect refund obligation if order is already paid
  SELECT payment_status INTO v_payment_status FROM orders WHERE id = v_req.order_id;
  IF v_payment_status = 'pago' AND v_has_adjustments THEN
    v_detect_result := auto_detect_refund_due(v_req.order_id);
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_final_status,
    'items_updated', v_updated,
    'total_claimed', v_total_claimed,
    'has_adjustments', v_has_adjustments,
    'has_unavailable', v_has_unavailable,
    'refund_detect', COALESCE(v_detect_result, 'null'::jsonb)
  );
END;
$$;

-- ACLs unchanged (already set in 0069)

-- ═══════════════════════════════════════════════════════════════════════════
-- 10. pg_cron jobs: scan for outbox events
-- ═══════════════════════════════════════════════════════════════════════════
-- Jobs ONLY enqueue outbox events, NEVER call HTTP/Cielo directly.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    -- Scan every 2 minutes for unprocessed refund_requested events
    PERFORM cron.schedule(
      'scan_refund_requested',
      '*/2 * * * *',
      $cron$
        INSERT INTO order_notification_outbox (order_id, event_type, recipient_type, payload, idempotency_key)
        SELECT
          r.order_id,
          'process_refund_requested',
          'system',
          jsonb_build_object('refund_id', r.id, 'amount_centavos', r.amount_centavos,
            'provider_payment_id', r.provider_payment_id),
          r.order_id || ':process_refund:' || r.id
        FROM refunds r
        WHERE r.status = 'requested'
          AND r.requested_at < now() - interval '30 seconds'
        LIMIT 10
        ON CONFLICT (idempotency_key) DO NOTHING;
      $cron$
    );

    -- Scan every 5 minutes for uncertain refunds needing reconciliation
    PERFORM cron.schedule(
      'scan_refund_reconciliation',
      '*/5 * * * *',
      $cron$
        INSERT INTO order_notification_outbox (order_id, event_type, recipient_type, payload, idempotency_key)
        SELECT
          r.order_id,
          'process_refund_reconciliation',
          'system',
          jsonb_build_object('refund_id', r.id, 'amount_centavos', r.amount_centavos,
            'provider_payment_id', r.provider_payment_id),
          r.order_id || ':process_reconciliation:' || r.id || ':' || extract(epoch from now())::bigint
        FROM refunds r
        WHERE r.status = 'uncertain'
          AND r.uncertain_at < now() - interval '2 minutes'
        LIMIT 10
        ON CONFLICT (idempotency_key) DO NOTHING;
      $cron$
    );
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 11. RLS policies
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;

CREATE POLICY service_role_all_refunds ON public.refunds
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY admin_read_refunds ON public.refunds
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE id = auth.uid() AND role = 'admin'
    )
  );

-- ═══════════════════════════════════════════════════════════════════════════
-- 12. Comments
-- ═══════════════════════════════════════════════════════════════════════════

COMMENT ON TABLE public.refunds IS
  'Pacote C: Append-only refund ledger. Each row = one refund obligation with full lifecycle tracking.';

COMMENT ON FUNCTION public.compute_refund_due(uuid) IS
  'Pacote C: Pure detection — returns refund_due = effectively_paid - payable - reserved. No side effects.';

COMMENT ON FUNCTION public.auto_detect_refund_due(uuid) IS
  'Pacote C: Defensive auto-detection. Safe to call anytime. Creates claim if refund_due > 0.';

COMMENT ON FUNCTION public.claim_refund(uuid, int, text, text, text) IS
  'Pacote C: Creates a refund obligation row + outbox event. Idempotent via source_idempotency_key.';

COMMENT ON FUNCTION public.mark_refund_processing(uuid, int) IS
  'Pacote C: Transitions refund requested→processing. Records baseline VoidedAmount for Cielo reconciliation.';

COMMENT ON FUNCTION public.mark_refund_completed(uuid, text, jsonb) IS
  'Pacote C: Transitions refund processing/uncertain→completed. Updates order refund_status.';

COMMENT ON FUNCTION public.mark_refund_failed(uuid, text) IS
  'Pacote C: Transitions refund requested/processing→failed. Failed refunds do NOT count as reserved.';

COMMENT ON FUNCTION public.mark_refund_uncertain(uuid, text) IS
  'Pacote C: Transitions refund processing→uncertain. Enqueues reconciliation outbox event.';

COMMENT ON FUNCTION public.reconcile_refund(uuid, int, jsonb) IS
  'Pacote C: Cielo VoidedAmount reconciliation. Compares actual vs expected cumulative void.';

COMMIT;
