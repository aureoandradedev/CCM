/**
 * Nonpayment cleanup — processes outbox events for orders cancelled by
 * payment deadline expiry or shipping cutoff. Releases resources that
 * the SQL cron cannot handle (requires backend/external API calls).
 *
 * Cleanup steps:
 *   1. Release CCM stock reservations
 *   2. Release credit from the ledger
 *   3. Void card authorization (if applicable)
 *   4. Cancel pending POs and supplier requests
 */
import { releaseCcmStock } from "./ccm-payment-lock.mjs";
import { releaseOrderCredit } from "./ccm-economic-protection.mjs";
import { cancelarCartaoAutorizado } from "./pagamentos.mjs";
import { db, registrarEvento } from "./supabase.mjs";

export async function processNonpaymentCleanupOutbox() {
  const { data: events, error } = await db()
    .from("order_notification_outbox")
    .select("id, order_id, event_type, payload")
    .eq("status", "pending")
    .eq("event_type", "nonpayment_cleanup")
    .order("created_at", { ascending: true })
    .limit(20);

  if (error) throw new Error(error.message);
  if (!events?.length) return { ok: true, processed: 0, results: [] };

  const results = [];
  for (const evt of events) {
    let status = "sent";
    let detail = {};
    try {
      detail = await cleanupOrder(evt.order_id, evt.payload);
    } catch (e) {
      status = "failed";
      detail = { error: e?.message };
      console.error(`[nonpayment-cleanup] failed for order ${evt.order_id}:`, e?.message);
    }

    const patch = { status };
    if (status === "sent") patch.sent_at = new Date().toISOString();
    await db().from("order_notification_outbox").update(patch).eq("id", evt.id);

    results.push({ id: evt.id, order_id: evt.order_id, status, ...detail });
  }

  return { ok: true, processed: results.length, results };
}

async function cleanupOrder(orderId, payload) {
  const steps = {};

  // 1. Release CCM stock reservations
  try {
    const stockResult = await releaseCcmStock(orderId);
    steps.stock = stockResult ? { released: stockResult.releasedCount } : { skipped: true };
  } catch (e) {
    steps.stock = { error: e?.message };
    console.error("[nonpayment-cleanup] stock release failed:", orderId, e?.message);
  }

  // 2. Release credit from ledger
  try {
    const creditResult = await releaseOrderCredit(orderId);
    steps.credit = creditResult?.ok ? { released: true } : { skipped: true };
  } catch (e) {
    steps.credit = { error: e?.message };
    console.error("[nonpayment-cleanup] credit release failed:", orderId, e?.message);
  }

  // 3. Void card authorization (if was authorized)
  if (payload?.was_authorized) {
    try {
      const voidResult = await cancelarCartaoAutorizado(orderId, "nonpayment_deadline_expired", null);
      steps.card_void = voidResult?.ok ? { voided: true } : { skipped: true };
    } catch (e) {
      if (e?.status === 409) {
        steps.card_void = { skipped: true, reason: e?.message };
      } else {
        steps.card_void = { error: e?.message };
        console.error("[nonpayment-cleanup] card void failed:", orderId, e?.message);
      }
    }
  }

  // 4. Cancel pending supplier requests and POs
  try {
    const { error: reqErr } = await db().rpc("cancel_order_requests", { p_order_id: orderId });
    if (reqErr) throw new Error(reqErr.message);
    steps.supplier_requests = { cancelled: true };
  } catch (e) {
    steps.supplier_requests = { error: e?.message };
    console.error("[nonpayment-cleanup] cancel requests failed:", orderId, e?.message);
  }

  // 5. Mark cleanup as done
  try {
    await db().rpc("mark_nonpayment_cleanup_done", {
      p_order_id: orderId,
      p_detail: steps,
    });
  } catch (e) {
    console.error("[nonpayment-cleanup] mark done failed:", orderId, e?.message);
  }

  await registrarEvento(orderId, "nonpayment_cleanup_completed", steps);

  return { cleanup: steps };
}
