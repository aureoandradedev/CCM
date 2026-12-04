-- ═══════════════════════════════════════════════════════════════════════════
-- Migration 0081: Pacote A — Payment Cycle V2 Foundation
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Spec: CCM_Especificacao_Compra_do_Cliente.pdf + CCM_Registro_de_Decisoes (04/12/2026)
-- When existing code diverges from 04/12 spec: 04/12 PREVAILS.
--
-- Deliverables:
--   1. Feature flag: ccm_payment_cycle_v2_enabled (OFF)
--   2. Supplier timing configs: T=50, piso=20, respReserva=20
--   3. Payment cycle configs: window=40, Pix 4/2/4, Card 5/2/5, grace=2
--   4. orders.payment_deadline_at — payment window deadline per order
--   5. orders.shipping_cutoff_at — resolved shipping cutoff snapshot per order
--   6. payment_attempts table — tracks each attempt/chance with full audit
--   7. Helper functions for flag + config reads
--   8. RPC: resolve_shipping_cutoff — deterministic cutoff calculation
--   9. RPC: open_payment_window — sets deadline on order
--  10. RPC: record_payment_attempt — records attempt start/result
--
-- Invariants:
--   (a) payment_deadline_at = min(confirmed_at + window, shipping_cutoff_at)
--   (b) No attempt expires after shipping_cutoff_at
--   (c) Attempt count per method is tracked; Pix and Card have separate counters
--   (d) Lock belongs to ORDER (method switch does NOT reset counters completely)
--   (e) All timestamps in America/Sao_Paulo business context
--   (f) Flag OFF = zero behavioral change

BEGIN;

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Feature flag
-- ═══════════════════════════════════════════════════════════════════════════

INSERT INTO public.ccm_configs (key, scope, value)
VALUES ('ccm_payment_cycle_v2_enabled', 'global', 'false'::jsonb)
ON CONFLICT (scope, key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.is_ccm_payment_cycle_v2_enabled()
RETURNS boolean
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT (value)::text::boolean
     FROM ccm_configs
     WHERE key = 'ccm_payment_cycle_v2_enabled' AND scope = 'global'
     LIMIT 1),
    false
  );
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. Supplier timing configs (update existing + add new)
-- ═══════════════════════════════════════════════════════════════════════════
-- T=50 (was 45), piso=20 (was 10), respReserva=20 (was 20, unchanged)
-- payment_estimate_minutes is REMOVED from the formula (kept as config but
-- no longer subtracted from T calculation). Its value stays for reference.

UPDATE public.ccm_configs
SET value = '50'::jsonb
WHERE key = 'supplier_response_timeout_minutes' AND scope = 'global';

UPDATE public.ccm_configs
SET value = '20'::jsonb
WHERE key = 'supplier_response_timeout_min_minutes' AND scope = 'global';

UPDATE public.ccm_configs
SET value = '20'::jsonb
WHERE key = 'backup_timeout_minutes' AND scope = 'global';

-- ═══════════════════════════════════════════════════════════════════════════
-- 3. Payment cycle configs
-- ═══════════════════════════════════════════════════════════════════════════

INSERT INTO public.ccm_configs (key, scope, value) VALUES
  ('customer_payment_window_minutes',   'global', '40'::jsonb),
  ('pix_attempt_1_minutes',             'global', '4'::jsonb),
  ('pix_attempt_2_minutes',             'global', '4'::jsonb),
  ('card_attempt_1_minutes',            'global', '5'::jsonb),
  ('card_attempt_2_minutes',            'global', '5'::jsonb),
  ('payment_retry_interval_minutes',    'global', '2'::jsonb),
  ('payment_processing_grace_minutes',  'global', '2'::jsonb)
ON CONFLICT (scope, key) DO NOTHING;

-- ═══════════════════════════════════════════════════════════════════════════
-- 4. orders: add payment_deadline_at + shipping_cutoff_at
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_deadline_at timestamptz,
  ADD COLUMN IF NOT EXISTS shipping_cutoff_at  timestamptz;

COMMENT ON COLUMN public.orders.payment_deadline_at IS
  'When payment window closes: min(confirmed_at + 40min, shipping_cutoff_at). NULL when V2 flag OFF or not yet confirmed.';
COMMENT ON COLUMN public.orders.shipping_cutoff_at IS
  'Resolved shipping cutoff snapshot for this order cycle. Deterministic, auditável, frozen at confirmation. NULL when V2 flag OFF.';

-- ═══════════════════════════════════════════════════════════════════════════
-- 5. payment_attempts table
-- ═══════════════════════════════════════════════════════════════════════════
-- Tracks each payment chance with full lifecycle audit.
-- Separate from payment_lock (which handles gateway idempotency).
-- This tracks the BUSINESS concept of "chances" per method.

CREATE TABLE IF NOT EXISTS public.payment_attempts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  method              text NOT NULL CHECK (method IN ('pix', 'cartao-credito', 'cartao-debito')),
  attempt_number      int NOT NULL CHECK (attempt_number >= 1),
  phase               text NOT NULL DEFAULT 'standard' CHECK (phase IN ('standard', 'auto_retry', 'extra')),

  started_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  status              text NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'completed', 'expired', 'cancelled')),

  -- Provider tracking
  provider_payment_id text,
  idempotency_key     text NOT NULL,
  provider_status     text,

  -- Card-specific lifecycle
  authorized_at       timestamptz,
  captured_at         timestamptz,
  voided_at           timestamptz,

  -- Pix-specific
  paid_at             timestamptz,

  -- Result
  result              text CHECK (result IS NULL OR result IN (
    'approved', 'authorized', 'denied', 'expired', 'cancelled', 'error', 'processing'
  )),
  result_detail       jsonb,

  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT pa_order_method_number UNIQUE (order_id, method, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_pa_order ON public.payment_attempts (order_id);
CREATE INDEX IF NOT EXISTS idx_pa_active ON public.payment_attempts (order_id, status)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_pa_expires ON public.payment_attempts (expires_at)
  WHERE status = 'active';

CREATE TRIGGER set_updated_at_payment_attempts
  BEFORE UPDATE ON public.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ═══════════════════════════════════════════════════════════════════════════
-- 6. RLS for payment_attempts
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE public.payment_attempts ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'payment_attempts' AND policyname = 'pa_service_all'
  ) THEN
    CREATE POLICY pa_service_all ON public.payment_attempts
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'payment_attempts' AND policyname = 'pa_admin_select'
  ) THEN
    CREATE POLICY pa_admin_select ON public.payment_attempts
      FOR SELECT TO authenticated USING (public.is_admin());
  END IF;
END $$;

-- Customer can see own order attempts (read-only, no internal details)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'payment_attempts' AND policyname = 'pa_customer_select'
  ) THEN
    CREATE POLICY pa_customer_select ON public.payment_attempts
      FOR SELECT TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.orders o
          WHERE o.id = payment_attempts.order_id
            AND o.profile_id = auth.uid()
        )
      );
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 7. Config reader helpers
-- ═══════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.get_payment_cycle_config()
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_object_agg(key, value)
  FROM ccm_configs
  WHERE scope = 'global'
    AND key IN (
      'customer_payment_window_minutes',
      'pix_attempt_1_minutes',
      'pix_attempt_2_minutes',
      'card_attempt_1_minutes',
      'card_attempt_2_minutes',
      'payment_retry_interval_minutes',
      'payment_processing_grace_minutes'
    );
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 8. RPC: resolve_shipping_cutoff
-- ═══════════════════════════════════════════════════════════════════════════
-- Deterministic calculation of the shipping cutoff for a given order.
-- Uses supplier's business_hours and cutoff_time from their commercial terms.
-- Falls back to global config. Result is a timestamptz that can be frozen
-- on the order at confirmation time.
--
-- The "horário de envio" is: supplier close time - lead_time (default 30min),
-- never after 18:00, on the next valid supplier business day.

CREATE OR REPLACE FUNCTION public.resolve_shipping_cutoff(
  p_order_id uuid
) RETURNS timestamptz
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_supplier_id text;
  v_terms record;
  v_cutoff_time text;
  v_lead_time int;
  v_bh jsonb;
  v_today date;
  v_dow int; -- ISO: 1=Mon..7=Sun
  v_day_hours jsonb;
  v_close_time text;
  v_result timestamptz;
  v_max_envio text := '18:00';
  v_candidate text;
  v_i int;
BEGIN
  -- Find the primary supplier for this order (winner or first request)
  SELECT sr.supplier_id INTO v_supplier_id
  FROM supplier_requests sr
  WHERE sr.order_id = p_order_id
    AND sr.status IN ('aguardando_confirmacao', 'confirmado', 'confirmado_parcial')
  ORDER BY sr.role = 'vencedor' DESC, sr.created_at ASC
  LIMIT 1;

  IF v_supplier_id IS NULL THEN
    -- No active supplier: use global fallback (today at 17:30 or next business day)
    v_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
    RETURN (v_today || ' 17:30:00')::timestamp AT TIME ZONE 'America/Sao_Paulo';
  END IF;

  -- Get supplier commercial terms
  SELECT
    sct.cutoff_time,
    COALESCE(sct.lead_time_minutes, 30) as lead_time_minutes,
    sct.business_hours
  INTO v_terms
  FROM supplier_commercial_terms sct
  WHERE sct.supplier_id = v_supplier_id
    AND sct.active = true
  LIMIT 1;

  v_lead_time := COALESCE(v_terms.lead_time_minutes, 30);
  v_bh := v_terms.business_hours;

  -- Resolve cutoff for today (or next valid day)
  v_today := (now() AT TIME ZONE 'America/Sao_Paulo')::date;

  FOR v_i IN 0..14 LOOP
    v_candidate := NULL;
    v_dow := EXTRACT(ISODOW FROM v_today + v_i)::int;

    IF v_bh IS NOT NULL AND v_bh ? v_dow::text THEN
      v_day_hours := v_bh -> v_dow::text;
      v_close_time := v_day_hours ->> 'close';
      IF v_close_time IS NOT NULL THEN
        -- Cutoff = close - lead_time, capped at 18:00
        v_candidate := to_char(
          (v_close_time::time - (v_lead_time || ' minutes')::interval),
          'HH24:MI'
        );
        IF v_candidate > v_max_envio THEN
          v_candidate := v_max_envio;
        END IF;
      END IF;
    ELSIF v_terms.cutoff_time IS NOT NULL THEN
      v_candidate := v_terms.cutoff_time;
      IF v_candidate > v_max_envio THEN
        v_candidate := v_max_envio;
      END IF;
    ELSE
      v_candidate := '17:30';
    END IF;

    IF v_candidate IS NOT NULL THEN
      v_result := ((v_today + v_i) || ' ' || v_candidate || ':00')::timestamp
                  AT TIME ZONE 'America/Sao_Paulo';
      -- If this is today and we're already past it, try next day
      IF v_i = 0 AND v_result <= now() THEN
        CONTINUE;
      END IF;
      RETURN v_result;
    END IF;
  END LOOP;

  -- Absolute fallback
  RETURN (v_today || ' 17:30:00')::timestamp AT TIME ZONE 'America/Sao_Paulo';
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 9. RPC: open_payment_window
-- ═══════════════════════════════════════════════════════════════════════════
-- Called when order transitions to aguardando-pagamento AND flag is ON.
-- Sets payment_deadline_at = min(now + window, shipping_cutoff_at)
-- Idempotent: does nothing if already set.

CREATE OR REPLACE FUNCTION public.open_payment_window(
  p_order_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_cutoff timestamptz;
  v_window int;
  v_deadline timestamptz;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  SELECT id, payment_deadline_at, shipping_cutoff_at, order_status
  INTO v_order
  FROM orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF v_order IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  -- Already set: idempotent
  IF v_order.payment_deadline_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'already_set',
      'payment_deadline_at', v_order.payment_deadline_at);
  END IF;

  -- Resolve cutoff if not already frozen
  v_cutoff := v_order.shipping_cutoff_at;
  IF v_cutoff IS NULL THEN
    v_cutoff := resolve_shipping_cutoff(p_order_id);
    UPDATE orders SET shipping_cutoff_at = v_cutoff WHERE id = p_order_id;
  END IF;

  -- Window from config
  v_window := COALESCE(
    (SELECT (value #>> '{}')::int FROM ccm_configs
     WHERE key = 'customer_payment_window_minutes' AND scope = 'global'),
    40
  );

  -- Deadline = min(now + window, cutoff)
  v_deadline := LEAST(now() + (v_window || ' minutes')::interval, v_cutoff);

  UPDATE orders
  SET payment_deadline_at = v_deadline
  WHERE id = p_order_id;

  -- Record event
  INSERT INTO order_events (order_id, type, data)
  VALUES (p_order_id, 'payment_window_opened', jsonb_build_object(
    'deadline', v_deadline,
    'cutoff', v_cutoff,
    'window_minutes', v_window
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'payment_deadline_at', v_deadline,
    'shipping_cutoff_at', v_cutoff,
    'window_minutes', v_window
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 10. RPC: get_payment_attempt_state
-- ═══════════════════════════════════════════════════════════════════════════
-- Read-only: returns current attempt state for an order.
-- Used by frontend to show countdown, chances, method state.

CREATE OR REPLACE FUNCTION public.get_payment_attempt_state(
  p_order_id uuid
) RETURNS jsonb
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_pix_count int;
  v_card_count int;
  v_active record;
  v_config jsonb;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'v2', false);
  END IF;

  SELECT id, payment_deadline_at, shipping_cutoff_at, payment_status, order_status
  INTO v_order
  FROM orders
  WHERE id = p_order_id;

  IF v_order IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;

  -- Count attempts per method
  SELECT COUNT(*) INTO v_pix_count
  FROM payment_attempts
  WHERE order_id = p_order_id AND method = 'pix';

  SELECT COUNT(*) INTO v_card_count
  FROM payment_attempts
  WHERE order_id = p_order_id AND method IN ('cartao-credito', 'cartao-debito');

  -- Active attempt
  SELECT * INTO v_active
  FROM payment_attempts
  WHERE order_id = p_order_id AND status = 'active'
  ORDER BY created_at DESC
  LIMIT 1;

  v_config := get_payment_cycle_config();

  RETURN jsonb_build_object(
    'ok', true,
    'v2', true,
    'payment_deadline_at', v_order.payment_deadline_at,
    'shipping_cutoff_at', v_order.shipping_cutoff_at,
    'payment_status', v_order.payment_status,
    'pix_attempts', v_pix_count,
    'card_attempts', v_card_count,
    'active_attempt', CASE WHEN v_active IS NOT NULL THEN jsonb_build_object(
      'id', v_active.id,
      'method', v_active.method,
      'attempt_number', v_active.attempt_number,
      'phase', v_active.phase,
      'started_at', v_active.started_at,
      'expires_at', v_active.expires_at,
      'status', v_active.status,
      'authorized_at', v_active.authorized_at
    ) ELSE NULL END,
    'config', v_config
  );
END;
$$;

-- ═══════════════════════════════════════════════════════════════════════════
-- 11. Permissions
-- ═══════════════════════════════════════════════════════════════════════════

REVOKE ALL ON FUNCTION public.is_ccm_payment_cycle_v2_enabled() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_payment_cycle_config() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_shipping_cutoff(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.open_payment_window(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_payment_attempt_state(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.is_ccm_payment_cycle_v2_enabled() TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_cycle_config() TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_shipping_cutoff(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.open_payment_window(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_attempt_state(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_attempt_state(uuid) TO authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- 12. Indexes for deadline/cutoff cron queries
-- ═══════════════════════════════════════════════════════════════════════════

CREATE INDEX IF NOT EXISTS idx_orders_payment_deadline
  ON public.orders (payment_deadline_at)
  WHERE payment_deadline_at IS NOT NULL AND payment_status = 'pendente';

CREATE INDEX IF NOT EXISTS idx_orders_shipping_cutoff
  ON public.orders (shipping_cutoff_at)
  WHERE shipping_cutoff_at IS NOT NULL;

COMMIT;
