-- ============================================================================
-- 0088: Pacote A — Payment Reminder Outbox Events
-- ============================================================================
-- Spec ref: section 7.1 "Pedido confirmado" reminder ladder:
--   [10] min → App + site banner ("Seu pedido aguarda pagamento · [Pagar agora]")
--   [20] min → WhatsApp (utilidade) with link
--   [30] min → IA phone call (roteiro A)
--   [40] min or envio → expired notification
--
-- Pattern: pg_cron inserts events into order_notification_outbox.
-- Backend polls and dispatches (WhatsApp, push, etc).
--
-- Depends on: 0081 (payment_deadline_at), 0083 (open_payment_window)
-- Gate: ccm_payment_cycle_v2_enabled
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Payment reminder ladder config
-- ============================================================================
-- Step minutes relative to payment window opening.
-- Channel mapping: app=push+banner, whatsapp=utility template, ia_call=AI roteiro A

INSERT INTO ccm_configs (key, scope, value)
VALUES (
  'payment_reminder_steps',
  'global',
  '[{"minute": 10, "channel": "app"}, {"minute": 20, "channel": "whatsapp"}, {"minute": 30, "channel": "ia_call"}]'::jsonb
)
ON CONFLICT (key, scope) DO NOTHING;

-- ============================================================================
-- 2. RPC: fire_payment_reminders — cron-driven, creates outbox events
-- ============================================================================
-- Finds orders in aguardando-pagamento that have passed reminder thresholds
-- but haven't had the corresponding outbox event yet.

CREATE OR REPLACE FUNCTION public.fire_payment_reminders()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_steps jsonb;
  v_step record;
  v_order record;
  v_elapsed_min int;
  v_sent int := 0;
  v_idem_key text;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  -- Load configured steps
  SELECT value INTO v_steps
  FROM ccm_configs
  WHERE key = 'payment_reminder_steps' AND scope = 'global';

  IF v_steps IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'no_config');
  END IF;

  -- Process each order that is awaiting payment
  FOR v_order IN
    SELECT o.id, o.code, o.payment_deadline_at, o.shipping_cutoff_at,
           o.payment_status, o.profile_id,
           o.customer->>'name' AS customer_name,
           o.customer->>'phone' AS customer_phone,
           EXTRACT(EPOCH FROM (now() - (o.payment_deadline_at - interval '40 minutes')))::int / 60 AS elapsed_min
    FROM orders o
    WHERE o.order_status = 'aguardando-pagamento'
      AND o.payment_status = 'pendente'
      AND o.payment_deadline_at IS NOT NULL
      AND o.payment_deadline_at > now()
    ORDER BY o.payment_deadline_at ASC
    LIMIT 100
  LOOP
    -- Elapsed minutes since payment window opened
    -- payment_deadline_at = window_opened_at + 40 (or cutoff), so we approximate
    v_elapsed_min := v_order.elapsed_min;
    IF v_elapsed_min < 0 THEN v_elapsed_min := 0; END IF;

    -- Check each step
    FOR v_step IN SELECT * FROM jsonb_array_elements(v_steps) AS s
    LOOP
      IF v_elapsed_min >= (v_step.value->>'minute')::int THEN
        v_idem_key := 'payment_reminder:' || v_order.id || ':' || (v_step.value->>'minute');

        -- Skip if already sent
        IF NOT EXISTS (
          SELECT 1 FROM order_notification_outbox
          WHERE idempotency_key = v_idem_key
        ) THEN
          INSERT INTO order_notification_outbox (
            order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
          ) VALUES (
            v_order.id,
            'payment_reminder',
            'customer',
            COALESCE(v_order.profile_id::text, v_order.customer_phone),
            jsonb_build_object(
              'step_minute', (v_step.value->>'minute')::int,
              'channel', v_step.value->>'channel',
              'order_code', v_order.code,
              'customer_name', v_order.customer_name,
              'customer_phone', v_order.customer_phone,
              'payment_deadline_at', v_order.payment_deadline_at,
              'shipping_cutoff_at', v_order.shipping_cutoff_at
            )
          );
          v_sent := v_sent + 1;
        END IF;
      END IF;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'sent', v_sent);
END;
$$;

-- ============================================================================
-- 3. RPC: fire_payment_expired_notifications — after deadline expires
-- ============================================================================
-- Creates an outbox event when payment deadline expires, telling the customer
-- their items are saved and they can reorder.
-- Called by check_payment_deadlines or by a separate cron right after.

CREATE OR REPLACE FUNCTION public.fire_payment_expired_notifications()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order record;
  v_sent int := 0;
  v_idem_key text;
BEGIN
  IF NOT is_ccm_payment_cycle_v2_enabled() THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true, 'reason', 'flag_off');
  END IF;

  -- Find orders that were just cancelled by deadline/cutoff
  FOR v_order IN
    SELECT o.id, o.code, o.profile_id,
           o.customer->>'name' AS customer_name,
           o.customer->>'phone' AS customer_phone
    FROM orders o
    WHERE o.order_status = 'cancelado'
      AND o.payment_status IN ('expirado', 'pendente')
      AND EXISTS (
        SELECT 1 FROM order_events e
        WHERE e.order_id = o.id
          AND e.type IN ('payment_deadline_expired', 'cutoff_no_payment')
          AND e.created_at > now() - interval '10 minutes'
      )
    ORDER BY o.created_at DESC
    LIMIT 50
  LOOP
    v_idem_key := 'payment_expired:' || v_order.id;

    IF NOT EXISTS (
      SELECT 1 FROM order_notification_outbox
      WHERE idempotency_key = v_idem_key
    ) THEN
      INSERT INTO order_notification_outbox (
        order_id, event_type, recipient_type, recipient_id, payload, idempotency_key
      ) VALUES (
        v_order.id,
        'payment_expired',
        'customer',
        COALESCE(v_order.profile_id::text, v_order.customer_phone),
        jsonb_build_object(
          'order_code', v_order.code,
          'customer_name', v_order.customer_name,
          'customer_phone', v_order.customer_phone,
          'message', 'O prazo para pagamento do seu pedido ' || v_order.code || ' terminou e ele não foi concluído. Seus itens continuam salvos: é só tocar em [Refazer pedido] quando quiser.'
        )
      );
      v_sent := v_sent + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'sent', v_sent);
END;
$$;

-- ============================================================================
-- 4. pg_cron jobs
-- ============================================================================
-- Payment reminders: every 1 minute (steps are 10/20/30 min)
-- Payment expired: every 2 minutes (runs after check_payment_deadlines)

SELECT cron.schedule(
  'fire_payment_reminders',
  '* * * * *',
  $$SELECT fire_payment_reminders()$$
);

SELECT cron.schedule(
  'fire_payment_expired_notifications',
  '*/2 * * * *',
  $$SELECT fire_payment_expired_notifications()$$
);

-- ============================================================================
-- 5. Permissions
-- ============================================================================

REVOKE ALL ON FUNCTION public.fire_payment_reminders() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fire_payment_expired_notifications() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.fire_payment_reminders() TO service_role;
GRANT EXECUTE ON FUNCTION public.fire_payment_expired_notifications() TO service_role;

COMMIT;
