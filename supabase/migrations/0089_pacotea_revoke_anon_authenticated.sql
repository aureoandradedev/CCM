-- ============================================================================
-- 0089: Pacote A — Fix function permissions (revoke anon + authenticated)
-- ============================================================================
-- Supabase's ALTER DEFAULT PRIVILEGES auto-grants EXECUTE to anon and
-- authenticated on new public functions. REVOKE ALL FROM PUBLIC only removes
-- the pseudo-role grant, not the named role grants.
-- This migration explicitly revokes from anon and authenticated.
-- ============================================================================

BEGIN;

-- === 0081: Payment cycle foundation ===
REVOKE ALL ON FUNCTION public.is_ccm_payment_cycle_v2_enabled() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_payment_cycle_config() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_shipping_cutoff(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.open_payment_window(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_payment_attempt_state(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.is_ccm_payment_cycle_v2_enabled() TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_cycle_config() TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_shipping_cutoff(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.open_payment_window(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_attempt_state(uuid) TO service_role, authenticated;

-- === 0082: Ladder business time (re-created check_notification_ladder) ===
REVOKE ALL ON FUNCTION public.check_notification_ladder() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_notification_ladder() TO service_role;

-- === 0083: Payment cycle wiring ===
REVOKE ALL ON FUNCTION public.trigger_open_payment_window() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_payment_attempt(uuid, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_payment_attempt(uuid, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_payment_attempts() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_payment_deadlines() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.trigger_open_payment_window() TO service_role;
GRANT EXECUTE ON FUNCTION public.record_payment_attempt(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_payment_attempt(uuid, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_payment_attempts() TO service_role;
GRANT EXECUTE ON FUNCTION public.check_payment_deadlines() TO service_role;

-- === 0084: Card authorize-only ===
REVOKE ALL ON FUNCTION public.confirm_card_authorized(uuid, text, int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.capture_card_payment(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.void_card_authorization(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_po_capture_readiness(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_stale_card_authorizations() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.confirm_card_authorized(uuid, text, int) TO service_role;
GRANT EXECUTE ON FUNCTION public.capture_card_payment(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.void_card_authorization(uuid, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_po_capture_readiness(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_stale_card_authorizations() TO service_role;

-- === 0085: Reconciliation ===
REVOKE ALL ON FUNCTION public.flag_orders_for_reconciliation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_reconciliation(uuid, int, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_payment_review(uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_payment_review_queue() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.flag_orders_for_reconciliation() TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_reconciliation(uuid, int, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_payment_review(uuid, text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_payment_review_queue() TO service_role;

-- === 0086: Nonpayment cleanup ===
REVOKE ALL ON FUNCTION public.flag_nonpayment_cleanup() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_nonpayment_cleanup_done(uuid, jsonb) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.flag_nonpayment_cleanup() TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_nonpayment_cleanup_done(uuid, jsonb) TO service_role;

-- === 0087: Reorder ===
REVOKE ALL ON FUNCTION public.prepare_reorder(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_reorder(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.prepare_reorder(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_reorder(uuid, uuid, jsonb) TO service_role;

-- === 0088: Payment reminders ===
REVOKE ALL ON FUNCTION public.fire_payment_reminders() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fire_payment_expired_notifications() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fire_payment_reminders() TO service_role;
GRANT EXECUTE ON FUNCTION public.fire_payment_expired_notifications() TO service_role;

COMMIT;
