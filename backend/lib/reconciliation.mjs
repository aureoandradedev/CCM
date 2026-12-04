/**
 * Payment reconciliation — backend processes outbox events that require
 * external Cielo queries. Follows the same outbox pattern as card lifecycle.
 *
 * Three event types:
 *   reconcile_payment — ambiguous payment needs Cielo query
 *   cutoff_pix_check  — Pix at shipping cutoff needs bank verification
 *
 * Called by POST /api/outbox/process-reconciliation
 */
import { gateway } from "./gateway.mjs";
import { confirmarPedidoPago, capturarCartaoAutorizado } from "./pagamentos.mjs";
import { pagamentoAprovadoPorProvedor } from "./payment-lock.mjs";
import { db } from "./supabase.mjs";

const RECONCILIATION_EVENTS = ["reconcile_payment", "cutoff_pix_check"];

export async function processReconciliationOutbox() {
  const { data: events, error } = await db()
    .from("order_notification_outbox")
    .select("id, order_id, event_type, payload")
    .eq("status", "pending")
    .in("event_type", RECONCILIATION_EVENTS)
    .order("created_at", { ascending: true })
    .limit(20);

  if (error) throw new Error(error.message);
  if (!events?.length) return { ok: true, processed: 0, results: [] };

  const results = [];
  for (const evt of events) {
    let status = "sent";
    let detail = {};
    try {
      if (evt.event_type === "reconcile_payment") {
        detail = await reconcilePayment(evt.order_id, evt.payload);
      } else if (evt.event_type === "cutoff_pix_check") {
        detail = await checkCutoffPix(evt.order_id, evt.payload);
      }
    } catch (e) {
      status = "failed";
      detail = { error: e?.message };
      console.error(`[reconciliation] ${evt.event_type} failed for order ${evt.order_id}:`, e?.message);
    }

    const patch = { status };
    if (status === "sent") patch.sent_at = new Date().toISOString();
    await db().from("order_notification_outbox").update(patch).eq("id", evt.id);

    results.push({ id: evt.id, order_id: evt.order_id, event_type: evt.event_type, status, ...detail });
  }

  return { ok: true, processed: results.length, results };
}

async function reconcilePayment(orderId, payload) {
  const cieloPaymentId = payload?.cielo_payment_id;
  if (!cieloPaymentId) {
    return resolveViaRpc(orderId, 0, "not_paid", { reason: "no_cielo_payment_id" });
  }

  const c = await gateway.consultar(cieloPaymentId);
  const cieloStatus = Number(c.status);

  if (cieloStatus === 2) {
    // Paid/Captured — confirm payment
    const paymentMethod = payload?.payment_method;
    if (paymentMethod === "pix") {
      await confirmarPedidoPago(orderId, {}, { kind: "reconciliation" });
    }
    return resolveViaRpc(orderId, cieloStatus, "paid", { source: "cielo_query" });
  }

  if (cieloStatus === 1) {
    // Authorized (card hold) — check if capture should happen
    return resolveViaRpc(orderId, cieloStatus, "processing", { note: "card_authorized_hold" });
  }

  if (cieloStatus === 12) {
    // Pix still pending — processing
    return resolveViaRpc(orderId, cieloStatus, "processing", { note: "pix_still_pending" });
  }

  // Status 3 (Denied), 10 (Voided), 13 (Aborted), 0 (NotFinished), etc.
  return resolveViaRpc(orderId, cieloStatus, "not_paid", { cielo_status_name: gateway.traduzStatus(cieloStatus) });
}

async function checkCutoffPix(orderId, payload) {
  const cieloPaymentId = payload?.cielo_payment_id;
  if (!cieloPaymentId) {
    return resolveViaRpc(orderId, 0, "not_paid", { reason: "no_cielo_payment_id_at_cutoff" });
  }

  const c = await gateway.consultar(cieloPaymentId);
  const cieloStatus = Number(c.status);

  if (pagamentoAprovadoPorProvedor(cieloStatus, "pix")) {
    // Pix paid at cutoff — confirm
    await confirmarPedidoPago(orderId, {}, { kind: "cutoff_reconciliation" });
    return resolveViaRpc(orderId, cieloStatus, "paid", { source: "cutoff_check" });
  }

  if (cieloStatus === 12) {
    // Still pending at cutoff — the fechamento grace period determines what happens
    const graceMinutes = Number(payload?.grace_minutes || 2);
    const cutoffAt = payload?.shipping_cutoff_at ? new Date(payload.shipping_cutoff_at) : null;

    if (cutoffAt && Date.now() > cutoffAt.getTime() + graceMinutes * 60_000) {
      // Past grace period: not paid
      return resolveViaRpc(orderId, cieloStatus, "not_paid", { reason: "past_cutoff_grace" });
    }

    // Within grace: still processing
    return resolveViaRpc(orderId, cieloStatus, "processing", { note: "pix_pending_within_grace" });
  }

  // Any other status at cutoff = not paid
  return resolveViaRpc(orderId, cieloStatus, "not_paid", { reason: "failed_at_cutoff" });
}

async function resolveViaRpc(orderId, cieloStatus, resolution, detail) {
  const { data, error } = await db().rpc("resolve_reconciliation", {
    p_order_id: orderId,
    p_cielo_status: cieloStatus,
    p_resolution: resolution,
    p_detail: detail,
  });
  if (error) {
    console.error("[reconciliation] resolve_reconciliation RPC error:", error.message);
    throw new Error(error.message);
  }
  return { resolution: data?.resolution, cielo_status: cieloStatus, ...detail };
}
