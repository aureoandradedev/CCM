/**
 * Released stock queue — processes queue adjustment outbox events.
 *
 * When a customer accepts a queue offer, the SQL RPC creates a
 * 'queue_adjustment' outbox event. This module picks it up and:
 *   1. Checks current payment status (race protection: PAYMENT WINS)
 *   2. If Pix open → queries Cielo; if paid → cancel offer
 *   3. If card authorized → voids authorization
 *   4. Calls complete_queue_adjustment RPC to finalize
 */
import { statusPix, cancelarCartaoAutorizado } from "./pagamentos.mjs";
import { db, registrarEvento } from "./supabase.mjs";

export async function processQueueAdjustmentOutbox() {
  const { data: events, error } = await db()
    .from("order_notification_outbox")
    .select("id, order_id, event_type, payload")
    .eq("status", "pending")
    .eq("event_type", "queue_adjustment")
    .order("created_at", { ascending: true })
    .limit(20);

  if (error) throw new Error(error.message);
  if (!events?.length) return { ok: true, processed: 0, results: [] };

  const results = [];
  for (const evt of events) {
    let status = "sent";
    let detail = {};
    try {
      detail = await processAdjustment(evt.order_id, evt.payload);
    } catch (e) {
      status = "failed";
      detail = { error: e?.message };
      console.error(`[queue-adjustment] failed for order ${evt.order_id}:`, e?.message);
    }

    const patch = { status };
    if (status === "sent") patch.sent_at = new Date().toISOString();
    await db().from("order_notification_outbox").update(patch).eq("id", evt.id);

    results.push({ id: evt.id, order_id: evt.order_id, status, ...detail });
  }

  return { ok: true, processed: results.length, results };
}

async function processAdjustment(orderId, payload) {
  const steps = {};
  const offerId = payload?.offer_id;

  // 1. Check current order state (race protection)
  const { data: order, error: orderErr } = await db()
    .from("orders")
    .select("id, payment_status, payment_method, cielo_payment_id, card_authorized_at")
    .eq("id", orderId)
    .single();

  if (orderErr) throw new Error(orderErr.message);

  if (order.payment_status === "pago") {
    // PAYMENT WINS — cancel the offer via RPC (it checks too, but be explicit)
    steps.payment_wins = true;
    const { data: cancel, error: cancelErr } = await db().rpc("complete_queue_adjustment", {
      p_offer_id: offerId,
      p_detail: { payment_wins: true },
    });
    if (cancelErr) throw new Error(cancelErr.message);
    steps.rpc_result = cancel;
    await registrarEvento(orderId, "queue_adjustment_payment_wins", steps);
    return steps;
  }

  // 2. Handle open Pix — check if it was paid in Cielo
  if (order.payment_method === "pix" && order.cielo_payment_id) {
    try {
      const pixStatus = await statusPix(orderId);
      steps.pix_check = { status: pixStatus?.status };

      if (pixStatus?.status === "pago" || pixStatus?.status === "paid") {
        steps.payment_wins = true;
        const { data: cancel, error: cancelErr } = await db().rpc("complete_queue_adjustment", {
          p_offer_id: offerId,
          p_detail: { payment_wins: true, pix_paid: true },
        });
        if (cancelErr) throw new Error(cancelErr.message);
        steps.rpc_result = cancel;
        await registrarEvento(orderId, "queue_adjustment_pix_paid_wins", steps);
        return steps;
      }
    } catch (e) {
      steps.pix_check = { error: e?.message };
      console.error("[queue-adjustment] pix check failed:", orderId, e?.message);
    }
  }

  // 3. Handle card authorization — void it
  if (order.card_authorized_at && order.cielo_payment_id) {
    try {
      const voidResult = await cancelarCartaoAutorizado(orderId, "queue_adjustment", null);
      steps.card_void = voidResult?.ok ? { voided: true } : { skipped: true };
    } catch (e) {
      if (e?.status === 409) {
        steps.card_void = { skipped: true, reason: e?.message };
      } else {
        steps.card_void = { error: e?.message };
        console.error("[queue-adjustment] card void failed:", orderId, e?.message);
      }
    }
  }

  // 4. Complete the adjustment via RPC
  const { data: result, error: rpcErr } = await db().rpc("complete_queue_adjustment", {
    p_offer_id: offerId,
    p_detail: steps,
  });

  if (rpcErr) throw new Error(rpcErr.message);
  if (!result?.ok) {
    if (result?.cancelled && result?.reason === "payment_wins") {
      steps.payment_wins = true;
      await registrarEvento(orderId, "queue_adjustment_payment_wins_at_rpc", steps);
      return steps;
    }
    throw new Error(result?.error || "complete_queue_adjustment failed");
  }

  steps.rpc_result = result;
  await registrarEvento(orderId, "queue_adjustment_completed", steps);
  return steps;
}

export async function respondToQueueOffer(orderId, offerId, response, acceptedQty = null) {
  const { data, error } = await db().rpc("respond_queue_offer", {
    p_offer_id: offerId,
    p_response: response,
    p_accepted_qty: acceptedQty,
  });

  if (error) throw new Error(error.message);
  return data;
}
