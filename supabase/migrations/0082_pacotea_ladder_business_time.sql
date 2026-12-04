-- ============================================================================
-- Migration 0082: Pacote A — Notification ladder business time
-- ============================================================================
-- Adds fire_at column to supplier_notification_ladder for pre-computed
-- business-time-aware step timestamps. Updates check_notification_ladder
-- to use fire_at when available, falling back to elapsed wall-clock.
--
-- The backend pre-computes fire_at using addBusinessMinutes, so the SQL
-- cron function doesn't need to implement business-time arithmetic.
-- ============================================================================

-- 1. Add fire_at column
ALTER TABLE public.supplier_notification_ladder
  ADD COLUMN IF NOT EXISTS fire_at timestamptz;

COMMENT ON COLUMN public.supplier_notification_ladder.fire_at IS
  'Pre-computed timestamp when this step should fire (business time). NULL = legacy wall-clock.';

-- 2. Updated cron function that respects fire_at
CREATE OR REPLACE FUNCTION public.check_notification_ladder()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_flag boolean;
  v_rec record;
  v_elapsed_min int;
  v_step int;
  v_steps int[] := ARRAY[0, 10, 20, 30, 40];
  v_sent int := 0;
  v_idem_key text;
  v_total_timeout int;
  v_pre record;
  v_pre_found boolean;
BEGIN
  v_flag := is_ccm_supplier_backup_enabled();
  IF NOT v_flag THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'Feature flag OFF');
  END IF;

  FOR v_rec IN
    SELECT sr.id, sr.supplier_id, sr.order_id, sr.sent_at, sr.expires_at,
           sr.role, sr.status
    FROM supplier_requests sr
    WHERE sr.expires_at IS NOT NULL
      AND sr.status IN ('aguardando_confirmacao', 'confirmado_parcial')
      AND sr.expires_at > now()
    ORDER BY sr.sent_at ASC
    LIMIT 100
  LOOP
    v_elapsed_min := EXTRACT(EPOCH FROM (now() - v_rec.sent_at))::int / 60;
    v_total_timeout := EXTRACT(EPOCH FROM (v_rec.expires_at - v_rec.sent_at))::int / 60;

    -- Check for pre-computed fire_at rows (Pacote A business time)
    v_pre_found := false;
    FOR v_pre IN
      SELECT step_minutes, fire_at
      FROM supplier_notification_ladder
      WHERE supplier_request_id = v_rec.id
        AND fire_at IS NOT NULL
        AND sent_at IS NULL
      ORDER BY step_minutes ASC
    LOOP
      v_pre_found := true;
      IF v_pre.fire_at <= now() THEN
        UPDATE supplier_notification_ladder
          SET sent_at = now(), channel = 'outbox'
          WHERE supplier_request_id = v_rec.id
            AND step_minutes = v_pre.step_minutes
            AND fire_at IS NOT NULL
            AND sent_at IS NULL;

        IF FOUND THEN
          INSERT INTO order_notification_outbox (
            order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
          ) VALUES (
            v_rec.order_id,
            'supplier_reminder',
            'supplier',
            v_rec.supplier_id,
            jsonb_build_object(
              'request_id', v_rec.id,
              'step_minutes', v_pre.step_minutes,
              'total_timeout_minutes', v_total_timeout,
              'role', v_rec.role,
              'urgency', CASE
                WHEN v_pre.step_minutes::float / GREATEST(v_total_timeout, 1) >= 0.8 THEN 'critical'
                WHEN v_pre.step_minutes::float / GREATEST(v_total_timeout, 1) >= 0.6 THEN 'high'
                WHEN v_pre.step_minutes::float / GREATEST(v_total_timeout, 1) >= 0.4 THEN 'medium'
                ELSE 'low'
              END
            ),
            v_rec.order_id || ':supplier_reminder:' || v_rec.supplier_id || ':' || v_pre.step_minutes
          ) ON CONFLICT (idempotency_key) DO NOTHING;

          v_sent := v_sent + 1;
        END IF;
      END IF;
    END LOOP;

    -- If no pre-computed steps, fall back to wall-clock (legacy behavior)
    IF NOT v_pre_found THEN
      FOREACH v_step IN ARRAY v_steps
      LOOP
        IF v_step <= v_elapsed_min THEN
          v_idem_key := v_rec.id || ':ladder:' || v_step;

          INSERT INTO supplier_notification_ladder (
            supplier_request_id, step_minutes, channel, idempotency_key
          ) VALUES (
            v_rec.id, v_step, 'outbox', v_idem_key
          ) ON CONFLICT (idempotency_key) DO NOTHING;

          IF FOUND THEN
            INSERT INTO order_notification_outbox (
              order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
            ) VALUES (
              v_rec.order_id,
              'supplier_reminder',
              'supplier',
              v_rec.supplier_id,
              jsonb_build_object(
                'request_id', v_rec.id,
                'step_minutes', v_step,
                'total_timeout_minutes', v_total_timeout,
                'elapsed_minutes', v_elapsed_min,
                'role', v_rec.role,
                'urgency', CASE
                  WHEN v_step >= 40 THEN 'critical'
                  WHEN v_step >= 30 THEN 'high'
                  WHEN v_step >= 20 THEN 'medium'
                  ELSE 'low'
                END
              ),
              v_rec.order_id || ':supplier_reminder:' || v_rec.supplier_id || ':' || v_step
            ) ON CONFLICT (idempotency_key) DO NOTHING;

            v_sent := v_sent + 1;
          END IF;
        END IF;
      END LOOP;
    END IF;

    -- T-step: final warning within 1 minute of expiry (works with both modes)
    IF v_elapsed_min >= (v_total_timeout - 1) THEN
      v_idem_key := v_rec.id || ':ladder:T';

      INSERT INTO supplier_notification_ladder (
        supplier_request_id, step_minutes, channel, idempotency_key
      ) VALUES (
        v_rec.id, v_total_timeout, 'outbox', v_idem_key
      ) ON CONFLICT (idempotency_key) DO NOTHING;

      IF FOUND THEN
        INSERT INTO order_notification_outbox (
          order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
        ) VALUES (
          v_rec.order_id,
          'supplier_final_warning',
          'supplier',
          v_rec.supplier_id,
          jsonb_build_object(
            'request_id', v_rec.id,
            'total_timeout_minutes', v_total_timeout,
            'role', v_rec.role,
            'urgency', 'final'
          ),
          v_rec.order_id || ':supplier_final_warning:' || v_rec.supplier_id
        ) ON CONFLICT (idempotency_key) DO NOTHING;

        v_sent := v_sent + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'notifications_sent', v_sent);
END;
$$;

REVOKE ALL ON FUNCTION public.check_notification_ladder() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.check_notification_ladder() FROM anon;
REVOKE ALL ON FUNCTION public.check_notification_ladder() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.check_notification_ladder() TO service_role;
