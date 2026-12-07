-- ============================================================================
-- 0097: Pacote C — Refund Ledger
-- ============================================================================
--
-- Implements:
--   1. refunds table (ledger of all refund operations)
--   2. Partial unique index for serialization (1 active refund per payment)
--   3. create_refund_obligation — with over-refund guard + provider_request_id
--   4. claim_refund(uuid) — serialized claim, reads existing provider_request_id
--   5. save_refund_baseline — record VoidedAmount before operation
--   6. complete_refund — confirm Cielo success
--   7. fail_refund — record provider failure (explicit rejection only)
--   8. resolve_refund_reconciliation — 4-case state machine (never marks failed)
--   9. compute_refund_due — deterministic refund amount
--  10. auto_detect_refund_due(uuid, text) — caller provides source idempotency key
--  11. CREATE OR REPLACE capture_card_payment — passes stable source key
--  12. CREATE OR REPLACE confirm_supplier_request_v2 — passes stable source key
--  13. pg_cron jobs (stale detection + safety check → outbox only)
--
-- Dependencies: 0096 (compute_final_customer_payable, card_captured_amount_centavos)
-- ============================================================================

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Table: refunds
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.refunds (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                      bigint GENERATED ALWAYS AS IDENTITY,
  order_id                 uuid NOT NULL REFERENCES public.orders(id),
  provider_payment_id      text NOT NULL,
  amount_centavos          int NOT NULL CHECK (amount_centavos > 0),
  status                   text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'uncertain')),
  source                   text NOT NULL DEFAULT 'auto'
    CHECK (source IN ('auto', 'admin', 'reconciliation')),
  source_idempotency_key   text NOT NULL,
  provider_request_id      text,
  provider_voided_before   int,
  provider_voided_expected int,
  provider_voided_after    int,
  provider_response        jsonb,
  reason                   text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  claimed_at               timestamptz,
  completed_at             timestamptz,
  failed_at                timestamptz,
  actor_id                 uuid,
  actor_kind               text DEFAULT 'system' CHECK (actor_kind IN ('system', 'admin', 'cron'))
);

CREATE INDEX IF NOT EXISTS idx_refunds_order_id ON public.refunds(order_id);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON public.refunds(status);

-- Serialization: only 1 refund processing/uncertain at a time per provider_payment_id
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_one_active_per_payment
  ON public.refunds(provider_payment_id)
  WHERE status IN ('processing', 'uncertain');

-- Idempotency: each source key creates at most one refund
CREATE UNIQUE INDEX IF NOT EXISTS idx_refunds_source_idempotency
  ON public.refunds(source_idempotency_key);

-- Enable RLS (admin-only access via service_role)
ALTER TABLE public.refunds ENABLE ROW LEVEL SECURITY;

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. RPC: create_refund_obligation
-- ═══════════════════════════════════════════════════════════════════════════
-- Over-refund guard: FOR UPDATE on order, recompute refund_due, validate.
-- provider_request_id is generated here and persisted on the row.

CREATE OR REPLACE FUNCTION public.create_refund_obligation(
  p_order_id              uuid,
  p_provider_payment_id   text,
  p_amount_centavos       int,
  p_source                text DEFAULT 'auto',
  p_source_idempotency_key text DEFAULT NULL,
  p_reason                text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_refund_id uuid;
  v_key text;
  v_request_id text;
  v_due_result jsonb;
  v_refund_due int;
  v_existing_id uuid;
BEGIN
  IF p_amount_centavos IS NULL OR p_amount_centavos <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_amount');
  END IF;

  IF p_source_idempotency_key IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'source_idempotency_key_required');
  END IF;

  v_key := p_source_idempotency_key;

  -- Idempotency: if this key already exists, return existing row
  SELECT id INTO v_existing_id FROM refunds WHERE source_idempotency_key = v_key;
  IF v_existing_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'refund_id', v_existing_id, 'already', true);
  END IF;

  -- Serialize on the order row to prevent concurrent over-refund
  PERFORM 1 FROM orders WHERE id = p_order_id FOR UPDATE;

  -- Recompute refund_due inside the serialized transaction
  v_due_result := compute_refund_due(p_order_id);
  IF NOT (v_due_result ->> 'ok')::boolean THEN
    RETURN jsonb_build_object('ok', false, 'error', 'compute_refund_due_failed',
      'detail', v_due_result ->> 'error');
  END IF;

  v_refund_due := (v_due_result ->> 'refund_due')::int;

  IF p_amount_centavos > v_refund_due THEN
    RETURN jsonb_build_object('ok', false, 'error', 'over_refund',
      'requested', p_amount_centavos,
      'refund_due', v_refund_due);
  END IF;

  -- Generate provider_request_id at birth
  v_request_id := gen_random_uuid()::text;

  INSERT INTO refunds (
    order_id, provider_payment_id, amount_centavos,
    status, source, source_idempotency_key, provider_request_id, reason
  ) VALUES (
    p_order_id, p_provider_payment_id, p_amount_centavos,
    'pending', p_source, v_key, v_request_id, p_reason
  )
  ON CONFLICT (source_idempotency_key) DO NOTHING
  RETURNING id INTO v_refund_id;

  -- Race: another transaction inserted between our SELECT and INSERT
  IF v_refund_id IS NULL THEN
    SELECT id INTO v_refund_id FROM refunds WHERE source_idempotency_key = v_key;
    RETURN jsonb_build_object('ok', true, 'refund_id', v_refund_id, 'already', true);
  END IF;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (p_order_id, 'refund_obligation_created', jsonb_build_object(
    'refund_id', v_refund_id,
    'amount_centavos', p_amount_centavos,
    'source', p_source,
    'reason', p_reason,
    'provider_request_id', v_request_id
  ), 'system');

  INSERT INTO order_notification_outbox (
    order_id, event_type, recipient_type, payload, idempotency_key
  ) VALUES (
    p_order_id,
    'refund_requested',
    'system',
    jsonb_build_object(
      'refund_id', v_refund_id,
      'provider_payment_id', p_provider_payment_id,
      'amount_centavos', p_amount_centavos,
      'source', p_source
    ),
    p_order_id || ':refund_requested:' || v_refund_id
  ) ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN jsonb_build_object('ok', true, 'refund_id', v_refund_id,
    'provider_request_id', v_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.create_refund_obligation(uuid, text, int, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_refund_obligation(uuid, text, int, text, text, text) FROM anon;
REVOKE ALL ON FUNCTION public.create_refund_obligation(uuid, text, int, text, text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.create_refund_obligation(uuid, text, int, text, text, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. RPC: claim_refund
-- ═══════════════════════════════════════════════════════════════════════════
-- No longer receives provider_request_id — it was set at obligation creation.
-- Returns the existing provider_request_id from the row.

CREATE OR REPLACE FUNCTION public.claim_refund(
  p_refund_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_refund record;
  v_updated int;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_pending', 'current_status', v_refund.status);
  END IF;

  BEGIN
    UPDATE refunds SET
      status = 'processing',
      claimed_at = now()
    WHERE id = p_refund_id AND status = 'pending';

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'claim_race_lost');
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'error', 'serialization_conflict',
      'detail', 'Another refund is already processing for this payment');
  END;

  RETURN jsonb_build_object('ok', true, 'refund_id', p_refund_id,
    'provider_payment_id', v_refund.provider_payment_id,
    'amount_centavos', v_refund.amount_centavos,
    'provider_request_id', v_refund.provider_request_id);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_refund(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_refund(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.claim_refund(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.claim_refund(uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 3b. RPC: unclaim_refund
-- ═══════════════════════════════════════════════════════════════════════════
-- Used when processing → pending without an external call having been made.
-- E.g. baseline consultation failed before gateway.devolver was called.
-- Preserves provider_request_id for retry.

CREATE OR REPLACE FUNCTION public.unclaim_refund(
  p_refund_id uuid,
  p_reason    text DEFAULT 'baseline_unavailable'
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status <> 'processing' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_processing', 'current_status', v_refund.status);
  END IF;

  UPDATE refunds SET
    status = 'pending',
    claimed_at = NULL
  WHERE id = p_refund_id;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_unclaimed', jsonb_build_object(
    'refund_id', p_refund_id,
    'reason', p_reason,
    'provider_request_id', v_refund.provider_request_id
  ), 'system');

  RETURN jsonb_build_object('ok', true, 'refund_id', p_refund_id, 'status', 'pending');
END;
$$;

REVOKE ALL ON FUNCTION public.unclaim_refund(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.unclaim_refund(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION public.unclaim_refund(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.unclaim_refund(uuid, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. RPC: save_refund_baseline
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.save_refund_baseline(
  p_refund_id              uuid,
  p_provider_voided_before int,
  p_provider_voided_expected int
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  UPDATE refunds SET
    provider_voided_before = p_provider_voided_before,
    provider_voided_expected = p_provider_voided_expected
  WHERE id = p_refund_id AND status = 'processing';
END;
$$;

REVOKE ALL ON FUNCTION public.save_refund_baseline(uuid, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.save_refund_baseline(uuid, int, int) FROM anon;
REVOKE ALL ON FUNCTION public.save_refund_baseline(uuid, int, int) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.save_refund_baseline(uuid, int, int) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. RPC: complete_refund
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.complete_refund(
  p_refund_id          uuid,
  p_provider_response  jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  UPDATE refunds SET
    status = 'completed',
    completed_at = now(),
    provider_response = COALESCE(p_provider_response, provider_response)
  WHERE id = p_refund_id AND status IN ('processing', 'uncertain')
  RETURNING * INTO v_refund;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_processing_or_uncertain');
  END IF;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_completed', jsonb_build_object(
    'refund_id', p_refund_id,
    'amount_centavos', v_refund.amount_centavos,
    'source', v_refund.source
  ), 'system');

  RETURN jsonb_build_object('ok', true, 'refund_id', p_refund_id, 'amount', v_refund.amount_centavos);
END;
$$;

REVOKE ALL ON FUNCTION public.complete_refund(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_refund(uuid, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.complete_refund(uuid, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.complete_refund(uuid, jsonb) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. RPC: fail_refund
-- ═══════════════════════════════════════════════════════════════════════════
-- Used ONLY for explicit provider rejection. Reconciliation NEVER calls this.

CREATE OR REPLACE FUNCTION public.fail_refund(
  p_refund_id          uuid,
  p_provider_response  jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_refund record;
BEGIN
  UPDATE refunds SET
    status = 'failed',
    failed_at = now(),
    provider_response = COALESCE(p_provider_response, provider_response)
  WHERE id = p_refund_id AND status IN ('processing', 'uncertain')
  RETURNING * INTO v_refund;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_processing_or_uncertain');
  END IF;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_failed', jsonb_build_object(
    'refund_id', p_refund_id,
    'amount_centavos', v_refund.amount_centavos,
    'source', v_refund.source,
    'provider_response', p_provider_response
  ), 'system');

  RETURN jsonb_build_object('ok', true, 'refund_id', p_refund_id);
END;
$$;

REVOKE ALL ON FUNCTION public.fail_refund(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fail_refund(uuid, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.fail_refund(uuid, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.fail_refund(uuid, jsonb) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. RPC: resolve_refund_reconciliation — 4-case state machine
-- ═══════════════════════════════════════════════════════════════════════════
-- Case A: observed >= expected → completed
-- Case B: observed == before  → pending (retry, same provider_request_id)
-- Case C: before < observed < expected → uncertain
-- Case D: before is NULL → uncertain (can't determine)
-- NEVER marks failed — failed is only from explicit provider rejection.

CREATE OR REPLACE FUNCTION public.resolve_refund_reconciliation(
  p_refund_id              uuid,
  p_provider_voided_after  int
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_refund record;
  v_resolution text;
BEGIN
  SELECT * INTO v_refund FROM refunds WHERE id = p_refund_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'refund_not_found');
  END IF;

  IF v_refund.status NOT IN ('processing', 'uncertain') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_reconcilable', 'status', v_refund.status);
  END IF;

  -- Always persist the observed value
  UPDATE refunds SET provider_voided_after = p_provider_voided_after
  WHERE id = p_refund_id;

  -- Case D: no baseline — can't determine
  IF v_refund.provider_voided_before IS NULL THEN
    UPDATE refunds SET status = 'uncertain' WHERE id = p_refund_id;
    v_resolution := 'uncertain_no_baseline';

    INSERT INTO order_events (order_id, type, data, actor_kind)
    VALUES (v_refund.order_id, 'refund_reconciled_uncertain', jsonb_build_object(
      'refund_id', p_refund_id,
      'voided_before', NULL,
      'voided_after', p_provider_voided_after,
      'voided_expected', v_refund.provider_voided_expected,
      'reason', 'no_baseline'
    ), 'cron');

    RETURN jsonb_build_object('ok', true, 'resolution', v_resolution);
  END IF;

  -- Case A: observed >= expected → completed
  IF v_refund.provider_voided_expected IS NOT NULL
     AND p_provider_voided_after >= v_refund.provider_voided_expected THEN

    UPDATE refunds SET status = 'completed', completed_at = now() WHERE id = p_refund_id;
    v_resolution := 'completed';

    INSERT INTO order_events (order_id, type, data, actor_kind)
    VALUES (v_refund.order_id, 'refund_reconciled_completed', jsonb_build_object(
      'refund_id', p_refund_id,
      'voided_before', v_refund.provider_voided_before,
      'voided_after', p_provider_voided_after,
      'voided_expected', v_refund.provider_voided_expected,
      'amount_centavos', v_refund.amount_centavos
    ), 'cron');

    RETURN jsonb_build_object('ok', true, 'resolution', v_resolution);
  END IF;

  -- Case B: observed == before → pending (provider did NOT process, retry)
  IF p_provider_voided_after = v_refund.provider_voided_before THEN

    UPDATE refunds SET
      status = 'pending',
      claimed_at = NULL
    WHERE id = p_refund_id;
    v_resolution := 'pending_retry';

    INSERT INTO order_events (order_id, type, data, actor_kind)
    VALUES (v_refund.order_id, 'refund_reconciled_pending', jsonb_build_object(
      'refund_id', p_refund_id,
      'voided_before', v_refund.provider_voided_before,
      'voided_after', p_provider_voided_after,
      'voided_expected', v_refund.provider_voided_expected,
      'reason', 'provider_did_not_process'
    ), 'cron');

    -- Re-emit to outbox so it gets re-processed
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, payload, idempotency_key
    ) VALUES (
      v_refund.order_id,
      'refund_requested',
      'system',
      jsonb_build_object(
        'refund_id', p_refund_id,
        'provider_payment_id', v_refund.provider_payment_id,
        'amount_centavos', v_refund.amount_centavos,
        'source', v_refund.source
      ),
      v_refund.order_id || ':refund_retry:' || p_refund_id || ':' || now()::text
    ) ON CONFLICT (idempotency_key) DO NOTHING;

    RETURN jsonb_build_object('ok', true, 'resolution', v_resolution);
  END IF;

  -- Case C: between → uncertain (partial/unknown progress)
  UPDATE refunds SET status = 'uncertain' WHERE id = p_refund_id;
  v_resolution := 'uncertain_partial';

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_refund.order_id, 'refund_reconciled_uncertain', jsonb_build_object(
    'refund_id', p_refund_id,
    'voided_before', v_refund.provider_voided_before,
    'voided_after', p_provider_voided_after,
    'voided_expected', v_refund.provider_voided_expected,
    'reason', 'partial_progress'
  ), 'cron');

  RETURN jsonb_build_object('ok', true, 'resolution', v_resolution);
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_refund_reconciliation(uuid, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_refund_reconciliation(uuid, int) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_refund_reconciliation(uuid, int) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_refund_reconciliation(uuid, int) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. RPC: compute_refund_due
-- ═══════════════════════════════════════════════════════════════════════════
-- refund_due = amount_effectively_paid - final_customer_payable - refund_reserved
-- For card: amount_effectively_paid = card_captured_amount_centavos (NEVER authorized)
-- For Pix: amount_effectively_paid = total_centavos

CREATE OR REPLACE FUNCTION public.compute_refund_due(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order record;
  v_effectively_paid int;
  v_final_payable int;
  v_refund_reserved int;
  v_refund_due int;
BEGIN
  SELECT payment_method, payment_status, total_centavos,
         card_captured_amount_centavos, card_amount_centavos,
         cielo_payment_id
  INTO v_order FROM orders WHERE id = p_order_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  IF v_order.payment_status NOT IN ('pago', 'estornado') THEN
    RETURN jsonb_build_object('ok', true, 'refund_due', 0, 'reason', 'not_paid');
  END IF;

  IF v_order.payment_method LIKE 'cartao-%' THEN
    v_effectively_paid := COALESCE(v_order.card_captured_amount_centavos, v_order.total_centavos);
  ELSE
    v_effectively_paid := v_order.total_centavos;
  END IF;

  v_final_payable := compute_final_customer_payable(p_order_id);

  SELECT COALESCE(SUM(amount_centavos), 0) INTO v_refund_reserved
  FROM refunds
  WHERE order_id = p_order_id
    AND status IN ('pending', 'processing', 'completed', 'uncertain');

  v_refund_due := GREATEST(v_effectively_paid - v_final_payable - v_refund_reserved, 0);

  RETURN jsonb_build_object(
    'ok', true,
    'refund_due', v_refund_due,
    'effectively_paid', v_effectively_paid,
    'final_payable', v_final_payable,
    'refund_reserved', v_refund_reserved,
    'payment_method', v_order.payment_method,
    'provider_payment_id', v_order.cielo_payment_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_refund_due(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.compute_refund_due(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.compute_refund_due(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.compute_refund_due(uuid) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 9. RPC: auto_detect_refund_due(uuid, text)
-- ═══════════════════════════════════════════════════════════════════════════
-- Caller MUST provide p_source_idempotency_key (stable, deterministic).

CREATE OR REPLACE FUNCTION public.auto_detect_refund_due(
  p_order_id uuid,
  p_source_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_result jsonb;
  v_due int;
  v_provider_payment_id text;
  v_create_result jsonb;
BEGIN
  IF p_source_idempotency_key IS NULL OR p_source_idempotency_key = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'source_idempotency_key_required');
  END IF;

  v_result := compute_refund_due(p_order_id);

  IF NOT (v_result ->> 'ok')::boolean THEN
    RETURN v_result;
  END IF;

  v_due := (v_result ->> 'refund_due')::int;

  IF v_due <= 0 THEN
    RETURN jsonb_build_object('ok', true, 'action', 'none', 'refund_due', 0);
  END IF;

  v_provider_payment_id := v_result ->> 'provider_payment_id';
  IF v_provider_payment_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'no_provider_payment_id');
  END IF;

  v_create_result := create_refund_obligation(
    p_order_id,
    v_provider_payment_id,
    v_due,
    'auto',
    p_source_idempotency_key,
    'Auto-detected: paid > payable after fulfillment change'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'action', 'obligation_created',
    'refund_due', v_due,
    'create_result', v_create_result
  );
END;
$$;

REVOKE ALL ON FUNCTION public.auto_detect_refund_due(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auto_detect_refund_due(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION public.auto_detect_refund_due(uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.auto_detect_refund_due(uuid, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- 10. CREATE OR REPLACE: capture_card_payment (passes stable source key)
-- ═══════════════════════════════════════════════════════════════════════════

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

  IF p_captured_amount IS NULL OR p_captured_amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_captured_amount');
  END IF;

  IF p_captured_amount > COALESCE(v_order.card_amount_centavos, v_order.total_centavos) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'exceeds_authorized_amount',
      'authorized', COALESCE(v_order.card_amount_centavos, v_order.total_centavos),
      'requested', p_captured_amount);
  END IF;

  v_final_payable := compute_final_customer_payable(p_order_id);
  v_actual_capture := LEAST(p_captured_amount, v_final_payable);

  IF v_actual_capture <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'nothing_to_capture',
      'final_payable', v_final_payable);
  END IF;

  UPDATE public.orders SET
    payment_status = 'pago',
    paid_at = now(),
    card_captured_at = now(),
    card_captured_amount_centavos = v_actual_capture
  WHERE id = p_order_id;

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

  BEGIN
    v_detect_result := auto_detect_refund_due(
      p_order_id,
      p_order_id || ':capture:' || v_order.cielo_payment_id
    );
  EXCEPTION WHEN OTHERS THEN
    v_detect_result := jsonb_build_object('error', SQLERRM);
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'captured_amount', v_actual_capture,
    'final_payable', v_final_payable,
    'refund_detect', v_detect_result
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 11. CREATE OR REPLACE: confirm_supplier_request_v2 (passes stable source key)
-- ═══════════════════════════════════════════════════════════════════════════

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
  v_updated int := 0;
  v_total_claimed int := 0;
  v_has_adjustments boolean := false;
  v_final_status text;
  v_new_status text;
  v_new_removal text;
  v_detect_result jsonb;
  v_order_payment_status text;
BEGIN
  v_flag := is_ccm_supplier_confirmation_enabled();
  IF NOT v_flag THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Feature desativada');
  END IF;

  SELECT sr.*, sr.order_id INTO v_req
  FROM supplier_requests sr WHERE sr.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Solicitação não encontrada');
  END IF;

  IF v_req.supplier_id <> p_supplier_id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Fornecedor sem permissão');
  END IF;

  IF v_req.status NOT IN ('pending', 'requires_attention') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Status inválido', 'current', v_req.status);
  END IF;

  FOR v_conf IN SELECT * FROM jsonb_array_elements(p_confirmations)
  LOOP
    SELECT * INTO v_line
    FROM supplier_request_lines srl
    WHERE srl.request_id = p_request_id
      AND srl.order_item_id = (v_conf ->> 'order_item_id')::uuid
    FOR UPDATE;

    IF NOT FOUND THEN CONTINUE; END IF;

    SELECT * INTO v_oi
    FROM order_items
    WHERE id = v_line.order_item_id
    FOR UPDATE;

    IF NOT FOUND THEN CONTINUE; END IF;

    v_new_status := COALESCE(v_conf ->> 'status', 'confirmado');
    v_new_removal := NULL;

    IF v_new_status = 'indisponivel' THEN
      v_has_unavailable := true;
      v_new_removal := 'supplier_unavailable';
    ELSIF v_new_status = 'confirmado_parcial' THEN
      v_has_partial := true;
    ELSIF v_new_status IN ('divergencia_quantidade', 'divergencia_custo') THEN
      v_has_divergence := true;
    ELSIF v_new_status = 'em_analise' THEN
      v_has_review := true;
      v_all_confirmed := false;
    END IF;

    UPDATE supplier_request_lines SET
      status = v_new_status,
      qty_confirmed = COALESCE((v_conf ->> 'qty_confirmed')::int, v_line.qty_requested),
      unit_cost_confirmed = COALESCE((v_conf ->> 'unit_cost_confirmed')::numeric, v_line.unit_cost_requested),
      confirmed_at = now(),
      notes = COALESCE(v_conf ->> 'notes', notes)
    WHERE id = v_line.id;

    IF v_new_status <> 'em_analise' THEN
      UPDATE order_items SET
        qty_confirmed = COALESCE((v_conf ->> 'qty_confirmed')::int, v_oi.qty),
        supplier_cost_centavos = CASE
          WHEN (v_conf ->> 'unit_cost_confirmed') IS NOT NULL
          THEN CEIL((v_conf ->> 'unit_cost_confirmed')::numeric * 100)
          ELSE supplier_cost_centavos
        END,
        removal_reason = v_new_removal
      WHERE id = v_line.order_item_id;
    END IF;

    IF v_new_status NOT IN ('em_analise', 'indisponivel') THEN
      INSERT INTO supplier_item_claims (
        order_item_id, supplier_id, request_id, request_line_id,
        qty_claimed, claim_status
      ) VALUES (
        v_line.order_item_id,
        v_req.supplier_id,
        p_request_id,
        v_line.id,
        COALESCE((v_conf ->> 'qty_confirmed')::int, v_line.qty_requested),
        'confirmed'
      ) ON CONFLICT DO NOTHING;

      v_total_claimed := v_total_claimed + COALESCE((v_conf ->> 'qty_confirmed')::int, v_line.qty_requested);
    END IF;

    v_updated := v_updated + 1;
  END LOOP;

  IF v_has_review THEN
    v_final_status := 'requires_attention';
  ELSIF v_has_unavailable AND NOT v_has_partial AND NOT v_has_divergence AND v_updated = (
    SELECT count(*) FROM supplier_request_lines WHERE request_id = p_request_id
      AND status = 'indisponivel'
  ) THEN
    v_final_status := 'fully_unavailable';
  ELSIF v_has_partial OR v_has_divergence THEN
    v_final_status := 'confirmed_with_adjustments';
    v_has_adjustments := true;
  ELSE
    v_final_status := 'confirmed';
  END IF;

  UPDATE supplier_requests SET
    status = v_final_status,
    confirmed_at = CASE WHEN v_final_status <> 'requires_attention' THEN now() ELSE confirmed_at END
  WHERE id = p_request_id;

  INSERT INTO order_events (order_id, type, data, actor_kind)
  VALUES (v_req.order_id, 'supplier_confirmation_v2', jsonb_build_object(
    'request_id', p_request_id,
    'supplier_id', v_req.supplier_id,
    'final_status', v_final_status,
    'items_updated', v_updated,
    'total_claimed', v_total_claimed
  ), 'supplier');

  IF v_has_adjustments OR v_has_unavailable THEN
    UPDATE order_items SET
      line_centavos = qty_confirmed * unit_price_centavos
    WHERE order_id = v_req.order_id
      AND qty_confirmed IS NOT NULL
      AND qty_confirmed <> qty
      AND removal_reason IS NULL;
  END IF;

  IF v_has_unavailable THEN
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type, payload, idempotency_key
    ) VALUES (
      v_req.order_id, 'supplier_items_unavailable', 'system',
      jsonb_build_object('request_id', p_request_id, 'supplier_id', v_req.supplier_id),
      v_req.order_id || ':unavailable_v2:' || v_req.supplier_id || ':' || p_request_id
    ) ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  IF v_has_adjustments OR v_has_unavailable THEN
    INSERT INTO order_notification_outbox (
      order_id, event_type, recipient_type,
      recipient_id,
      payload, idempotency_key
    ) VALUES (
      v_req.order_id, 'divergencia_fornecedor', 'customer',
      COALESCE((SELECT profile_id::text FROM orders WHERE id = v_req.order_id), 'guest'),
      jsonb_build_object('request_id', p_request_id, 'supplier_id', v_req.supplier_id,
        'status', v_final_status),
      v_req.order_id || ':divergencia_v2:' || v_req.supplier_id || ':' || p_request_id
    ) ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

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

  -- Pacote C: auto-detect refund due if order is already paid
  SELECT payment_status INTO v_order_payment_status
  FROM orders WHERE id = v_req.order_id;

  IF v_order_payment_status = 'pago' AND (v_has_adjustments OR v_has_unavailable) THEN
    BEGIN
      v_detect_result := auto_detect_refund_due(
        v_req.order_id,
        v_req.order_id || ':auto:sr:' || p_request_id
      );
    EXCEPTION WHEN OTHERS THEN
      v_detect_result := jsonb_build_object('error', SQLERRM);
    END;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_final_status,
    'items_updated', v_updated,
    'total_claimed', v_total_claimed,
    'has_adjustments', v_has_adjustments,
    'has_unavailable', v_has_unavailable,
    'refund_detect', v_detect_result
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 12. pg_cron jobs (outbox-only, never HTTP)
-- ═══════════════════════════════════════════════════════════════════════════

SELECT cron.schedule(
  'ccm_refund_stale_detection',
  '*/5 * * * *',
  $$
  WITH stale AS (
    UPDATE public.refunds SET status = 'uncertain'
    WHERE status = 'processing'
      AND claimed_at < now() - interval '10 minutes'
    RETURNING id, order_id, provider_payment_id, amount_centavos
  )
  INSERT INTO public.order_notification_outbox (
    order_id, event_type, recipient_type, payload, idempotency_key
  )
  SELECT
    s.order_id,
    'refund_reconciliation_needed',
    'system',
    jsonb_build_object(
      'refund_id', s.id,
      'provider_payment_id', s.provider_payment_id,
      'amount_centavos', s.amount_centavos
    ),
    s.order_id || ':refund_recon:' || s.id
  FROM stale s
  ON CONFLICT (idempotency_key) DO NOTHING;
  $$
);

SELECT cron.schedule(
  'ccm_refund_safety_check',
  '*/15 * * * *',
  $$
  WITH candidates AS (
    SELECT o.id AS order_id, o.cielo_payment_id
    FROM public.orders o
    WHERE o.payment_status = 'pago'
      AND o.cielo_payment_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.refunds r
        WHERE r.order_id = o.id
          AND r.status IN ('pending', 'processing', 'uncertain')
      )
  ),
  checked AS (
    SELECT c.order_id, c.cielo_payment_id,
           (public.compute_refund_due(c.order_id) ->> 'refund_due')::int AS due
    FROM candidates c
  )
  INSERT INTO public.order_notification_outbox (
    order_id, event_type, recipient_type, payload, idempotency_key
  )
  SELECT
    ch.order_id,
    'refund_safety_check',
    'system',
    jsonb_build_object(
      'refund_due', ch.due,
      'provider_payment_id', ch.cielo_payment_id
    ),
    ch.order_id || ':refund_safety:' || date_trunc('day', now())::text
  FROM checked ch
  WHERE ch.due > 0
  ON CONFLICT (idempotency_key) DO NOTHING;
  $$
);

-- ═══════════════════════════════════════════════════════════════════════════
-- 13. Comments
-- ═══════════════════════════════════════════════════════════════════════════

COMMENT ON TABLE public.refunds IS
  'Pacote C: append-only refund ledger. Each row tracks one refund operation lifecycle.';

COMMENT ON FUNCTION public.create_refund_obligation(uuid, text, int, text, text, text) IS
  'Pacote C: creates a pending refund obligation with over-refund guard and born provider_request_id.';

COMMENT ON FUNCTION public.claim_refund(uuid) IS
  'Pacote C: atomically claims a pending refund for processing. Race-safe via partial unique index.';

COMMENT ON FUNCTION public.save_refund_baseline(uuid, int, int) IS
  'Pacote C: records Cielo VoidedAmount baseline before void call for reconciliation.';

COMMENT ON FUNCTION public.complete_refund(uuid, jsonb) IS
  'Pacote C: marks a processing/uncertain refund as completed.';

COMMENT ON FUNCTION public.fail_refund(uuid, jsonb) IS
  'Pacote C: marks a processing/uncertain refund as failed. Only from explicit provider rejection.';

COMMENT ON FUNCTION public.unclaim_refund(uuid, text) IS
  'Pacote C: returns processing → pending when no external call was made (e.g. baseline unavailable). Preserves provider_request_id for retry.';

COMMENT ON FUNCTION public.resolve_refund_reconciliation(uuid, int) IS
  'Pacote C: 4-case reconciliation: completed/pending-retry/uncertain. Never marks failed. ONLY for when external call was or may have been made.';

COMMENT ON FUNCTION public.compute_refund_due(uuid) IS
  'Pacote C: refund_due = amount_effectively_paid - final_payable - refund_reserved.';

COMMENT ON FUNCTION public.auto_detect_refund_due(uuid, text) IS
  'Pacote C: creates refund obligation if refund_due > 0. Caller provides stable source key.';

COMMIT;
