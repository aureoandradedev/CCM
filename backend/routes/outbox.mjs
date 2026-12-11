import { Router } from "express";
import { createHash, randomUUID } from "node:crypto";

import { ErroPedido } from "../lib/pedido.mjs";
import { capturarCartaoAutorizado, cancelarCartaoAutorizado, executeRefund, criarPix, statusPix } from "../lib/pagamentos.mjs";
import { gateway } from "../lib/gateway.mjs";
import { processReconciliationOutbox } from "../lib/reconciliation.mjs";
import { processNonpaymentCleanupOutbox } from "../lib/nonpayment-cleanup.mjs";
import { processQueueAdjustmentOutbox, respondToQueueOffer } from "../lib/released-stock-queue.mjs";
import { db, exigirLogin, exigirAdmin } from "../lib/supabase.mjs";
import { runResultProtection } from "../lib/ccm-economic-protection.mjs";
import { config } from "../lib/config.mjs";

const outbox = Router();

function responderErro(res, e) {
  if (e instanceof ErroPedido) return res.status(e.status).json({ ok: false, erro: e.message, ...e.extra });
  console.error("[outbox]", e?.message || e);
  return res.status(500).json({ ok: false, erro: "Erro interno." });
}

function exigirOutboxApiKey(req, res, next) {
  const key = config.outboxApiKey;
  if (!key) return res.status(503).json({ ok: false, erro: "OUTBOX_API_KEY não configurada." });
  const provided = (req.headers["x-outbox-key"] || "").toString().trim();
  if (!provided || provided !== key) return res.status(401).json({ ok: false, erro: "Chave inválida." });
  next();
}

/** GET /api/outbox?status=pending&limit=50 — polling pelo multigiro-wpp */
outbox.get("/", exigirOutboxApiKey, async (req, res) => {
  try {
    const status = req.query.status || "pending";
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const { data, error } = await db()
      .from("order_notification_outbox")
      .select("id, order_id, event_type, recipient_type, recipient_id, payload, status, created_at")
      .eq("status", status)
      .order("created_at", { ascending: true })
      .limit(limit);
    if (error) throw new ErroPedido(500, error.message);
    res.json({ ok: true, items: data || [] });
  } catch (e) {
    responderErro(res, e);
  }
});

/** PATCH /api/outbox — mark items as sent/failed */
outbox.patch("/", exigirOutboxApiKey, async (req, res) => {
  try {
    const updates = req.body?.updates;
    if (!Array.isArray(updates) || !updates.length) throw new ErroPedido(400, "updates[] obrigatório.");
    const results = [];
    for (const u of updates) {
      if (!u.id || !["sent", "failed", "skipped"].includes(u.status)) continue;
      const patch = { status: u.status };
      if (u.status === "sent") patch.sent_at = new Date().toISOString();
      const { error } = await db().from("order_notification_outbox").update(patch).eq("id", u.id);
      results.push({ id: u.id, ok: !error, error: error?.message });
    }
    res.json({ ok: true, results });
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/validate-token — validate guest access token */
outbox.post("/validate-token", async (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (!token || token.length !== 64) throw new ErroPedido(400, "Token inválido.");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const { data, error } = await db().rpc("validate_order_token", { p_token_hash: tokenHash });
    if (error) throw new ErroPedido(500, error.message);
    if (!data?.ok) throw new ErroPedido(401, data?.error || "Token inválido ou expirado.");
    res.json(data);
  } catch (e) {
    responderErro(res, e);
  }
});

/** GET /api/outbox/guest-order/:token — fetch order summary for guest link (B10) */
outbox.get("/guest-order/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();
    if (!token || token.length !== 64) throw new ErroPedido(400, "Token inválido.");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const { data: tv, error: tvErr } = await db().rpc("validate_order_token", { p_token_hash: tokenHash });
    if (tvErr) throw new ErroPedido(500, tvErr.message);
    if (!tv?.ok) throw new ErroPedido(401, tv?.error || "Token inválido ou expirado.");

    const orderId = tv.order_id;
    const SAFE_ORDER_COLS = "id, code, created_at, order_status, payment_status, payment_method, total_centavos, subtotal_centavos, discount_centavos, freight_centavos, wholesale_savings_centavos, items_count, delivery_method, address, paid_at, pix_expires_at, customer_acceptance_required, customer_accepted_at, discount_commercial_centavos, discount_credit_centavos";
    const SAFE_ITEM_COLS = "id, product_id, name, sku, image, unit, qty, price_tier, unit_price_centavos, retail_price_centavos, line_centavos, qty_confirmed, removal_reason";

    const [orderRes, itemsRes] = await Promise.all([
      db().from("orders").select(SAFE_ORDER_COLS).eq("id", orderId).single(),
      db().from("order_items").select(SAFE_ITEM_COLS).eq("order_id", orderId).order("created_at"),
    ]);
    if (orderRes.error || !orderRes.data) throw new ErroPedido(404, "Pedido não encontrado.");

    res.json({
      ok: true,
      order: orderRes.data,
      items: itemsRes.data ?? [],
    });
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/guest-pay/:token — initiate Pix payment via guest token (B10) */
outbox.post("/guest-pay/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();
    if (!token || token.length !== 64) throw new ErroPedido(400, "Token inválido.");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const { data: tv, error: tvErr } = await db().rpc("validate_order_token", { p_token_hash: tokenHash });
    if (tvErr) throw new ErroPedido(500, tvErr.message);
    if (!tv?.ok) throw new ErroPedido(401, tv?.error || "Token inválido ou expirado.");
    if (tv.scope !== "read_pay") throw new ErroPedido(403, "Token sem permissão de pagamento.");
    if (tv.order_status !== "aguardando-pagamento") throw new ErroPedido(422, "Pedido não está aguardando pagamento.");
    if (tv.payment_status === "pago") throw new ErroPedido(409, "Pedido já pago.");

    const result = await criarPix({ orderId: tv.order_id, clientTag: "guest-link" });
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

/** GET /api/outbox/guest-pix-status/:token — check Pix payment status via guest token */
outbox.get("/guest-pix-status/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();
    if (!token || token.length !== 64) throw new ErroPedido(400, "Token inválido.");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const { data: tv, error: tvErr } = await db().rpc("validate_order_token", { p_token_hash: tokenHash });
    if (tvErr) throw new ErroPedido(500, tvErr.message);
    if (!tv?.ok) throw new ErroPedido(401, tv?.error || "Token inválido ou expirado.");

    const result = await statusPix(tv.order_id);
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/supplier-gate — check if all supplier requests resolved */
outbox.post("/supplier-gate", exigirLogin, async (req, res) => {
  try {
    const orderId = String(req.body?.orderId || "").trim();
    if (!orderId) throw new ErroPedido(400, "orderId obrigatório.");
    const { data, error } = await db().rpc("check_order_request_gate", { p_order_id: orderId });
    if (error) throw new ErroPedido(500, error.message);

    // Bloco 3: after supplier gate resolves, run economic protection
    if (data?.ok && !data?.blocked) {
      try {
        const econ = await runResultProtection(orderId);
        if (econ) data.result_protection = econ;
      } catch (e) {
        console.error("[economic-protection] run failed:", orderId, e?.message ?? e);
      }
    }

    res.json(data);
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/process-card-lifecycle — process capture/void outbox events */
outbox.post("/process-card-lifecycle", async (req, res) => {
  const CARD_EVENTS = ["capture_card_ready", "void_card_ready", "void_card_stale"];
  try {
    const { data: events, error: fetchErr } = await db()
      .from("order_notification_outbox")
      .select("id, order_id, event_type, payload")
      .eq("status", "pending")
      .in("event_type", CARD_EVENTS)
      .order("created_at", { ascending: true })
      .limit(20);
    if (fetchErr) throw new ErroPedido(500, fetchErr.message);
    if (!events?.length) return res.json({ ok: true, processed: 0, results: [] });

    const results = [];
    for (const evt of events) {
      let status = "sent";
      let detail = {};
      try {
        const actor = { id: null, kind: "system" };
        if (evt.event_type === "capture_card_ready") {
          detail = await capturarCartaoAutorizado(evt.order_id, actor);
        } else {
          const reason = evt.event_type === "void_card_stale" ? "stale_authorization" : "supply_failed";
          detail = await cancelarCartaoAutorizado(evt.order_id, reason, actor);
        }
      } catch (e) {
        if (e instanceof ErroPedido && [404, 409, 422].includes(e.status)) {
          status = "skipped";
          detail = { skipped: e.message };
        } else {
          status = "failed";
          detail = { error: e?.message };
          console.error(`[card-lifecycle] ${evt.event_type} failed for order ${evt.order_id}:`, e?.message);
        }
      }

      const patch = { status };
      if (status === "sent") patch.sent_at = new Date().toISOString();
      await db().from("order_notification_outbox").update(patch).eq("id", evt.id);

      results.push({ id: evt.id, order_id: evt.order_id, event_type: evt.event_type, status, ...detail });
    }

    res.json({ ok: true, processed: results.length, results });
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/process-nonpayment-cleanup — process nonpayment cleanup events */
outbox.post("/process-nonpayment-cleanup", async (req, res) => {
  try {
    const result = await processNonpaymentCleanupOutbox();
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/process-reconciliation — process payment reconciliation outbox events */
outbox.post("/process-reconciliation", async (req, res) => {
  try {
    const result = await processReconciliationOutbox();
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/process-queue-adjustment — process released stock queue adjustments */
outbox.post("/process-queue-adjustment", async (req, res) => {
  try {
    const result = await processQueueAdjustmentOutbox();
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/respond-queue-offer — customer responds to a queue stock offer */
outbox.post("/respond-queue-offer", exigirLogin, async (req, res) => {
  try {
    const { offerId, response, acceptedQty } = req.body || {};
    if (!offerId) throw new ErroPedido(400, "offerId obrigatório.");
    if (!["accept", "decline"].includes(response)) {
      throw new ErroPedido(400, "response deve ser 'accept' ou 'decline'.");
    }
    const result = await respondToQueueOffer(
      null, offerId, response,
      acceptedQty != null ? Number(acceptedQty) : null
    );
    if (!result?.ok) throw new ErroPedido(422, result?.error || "Falha ao responder oferta.");
    res.json(result);
  } catch (e) {
    responderErro(res, e);
  }
});

/** GET /api/outbox/payment-review-queue — admin view of orders needing review */
outbox.get("/payment-review-queue", exigirAdmin, async (req, res) => {
  try {
    const { data, error } = await db().rpc("get_payment_review_queue");
    if (error) throw new ErroPedido(500, error.message);
    res.json(data);
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/resolve-review/:orderId — admin resolves a payment review */
outbox.post("/resolve-review/:orderId", exigirAdmin, async (req, res) => {
  try {
    const { resolution, reason } = req.body || {};
    if (!["confirm_paid", "confirm_not_paid", "void_authorized"].includes(resolution)) {
      throw new ErroPedido(400, "resolution must be: confirm_paid, confirm_not_paid, or void_authorized");
    }
    const { data, error } = await db().rpc("resolve_payment_review", {
      p_order_id: req.params.orderId,
      p_resolution: resolution,
      p_reason: reason || null,
      p_actor_id: req.usuario?.id || null,
    });
    if (error) throw new ErroPedido(500, error.message);
    if (!data?.ok) throw new ErroPedido(422, data?.error || "resolve failed");
    res.json(data);
  } catch (e) {
    responderErro(res, e);
  }
});

/** GET /api/outbox/queue-offers/:orderId — customer reads their queue offers */
outbox.get("/queue-offers/:orderId", exigirLogin, async (req, res) => {
  try {
    const orderId = req.params.orderId;
    const { data, error } = await db()
      .from("released_stock_offers")
      .select("id, queue_id, order_id, order_item_id, qty_offered, qty_accepted, status, offer_expires_at, adjustment_expires_at, payment_cycle_id, created_at")
      .eq("order_id", orderId)
      .order("created_at", { ascending: false });
    if (error) throw new ErroPedido(500, error.message);
    res.json({ ok: true, offers: data || [] });
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/process-refund-requested — process refund_requested outbox events */
outbox.post("/process-refund-requested", async (req, res) => {
  const REFUND_EVENTS = ["refund_requested", "refund_safety_check"];
  try {
    const { data: events, error: fetchErr } = await db()
      .from("order_notification_outbox")
      .select("id, order_id, event_type, payload")
      .eq("status", "pending")
      .in("event_type", REFUND_EVENTS)
      .order("created_at", { ascending: true })
      .limit(10);
    if (fetchErr) throw new ErroPedido(500, fetchErr.message);
    if (!events?.length) return res.json({ ok: true, processed: 0, results: [] });

    const results = [];
    for (const evt of events) {
      let status = "sent";
      let detail = {};
      try {
        const p = evt.payload || {};
        if (p.refund_id) {
          detail = await executeRefund(p.refund_id, p.provider_payment_id, p.amount_centavos);
        } else if (p.refund_due > 0) {
          const sourceKey = p.source_idempotency_key || (evt.order_id + ":safety:" + new Date().toISOString().slice(0, 10));
          const { data: detectResult } = await db().rpc("auto_detect_refund_due", { p_order_id: evt.order_id, p_source_idempotency_key: sourceKey });
          if (detectResult?.action === "obligation_created") {
            const rid = detectResult?.create_result?.refund_id;
            if (rid) detail = await executeRefund(rid, p.provider_payment_id, p.refund_due);
            else detail = { action: "obligation_created_pending" };
          } else {
            detail = { action: "no_refund_due" };
          }
        }
      } catch (e) {
        if (e instanceof ErroPedido && [404, 409, 422].includes(e.status)) {
          status = "skipped";
          detail = { skipped: e.message };
        } else {
          status = "failed";
          detail = { error: e?.message };
          console.error(`[refund-outbox] ${evt.event_type} failed for order ${evt.order_id}:`, e?.message);
        }
      }

      const patch = { status };
      if (status === "sent") patch.sent_at = new Date().toISOString();
      await db().from("order_notification_outbox").update(patch).eq("id", evt.id);
      results.push({ id: evt.id, order_id: evt.order_id, event_type: evt.event_type, status, ...detail });
    }

    res.json({ ok: true, processed: results.length, results });
  } catch (e) {
    responderErro(res, e);
  }
});

/** POST /api/outbox/process-refund-reconciliation — reconcile uncertain/stale refunds */
outbox.post("/process-refund-reconciliation", async (req, res) => {
  try {
    const { data: events, error: fetchErr } = await db()
      .from("order_notification_outbox")
      .select("id, order_id, event_type, payload")
      .eq("status", "pending")
      .eq("event_type", "refund_reconciliation_needed")
      .order("created_at", { ascending: true })
      .limit(10);
    if (fetchErr) throw new ErroPedido(500, fetchErr.message);
    if (!events?.length) return res.json({ ok: true, reconciled: 0, results: [] });

    const results = [];
    for (const evt of events) {
      let status = "sent";
      let detail = {};
      try {
        const p = evt.payload || {};
        const consultation = await gateway.consultar(p.provider_payment_id);
        const { data: reconResult, error: reconErr } = await db().rpc("resolve_refund_reconciliation", {
          p_refund_id: p.refund_id,
          p_provider_voided_after: consultation.voidedAmount ?? 0,
        });
        if (reconErr) throw new ErroPedido(500, reconErr.message);
        detail = reconResult || {};
      } catch (e) {
        status = "failed";
        detail = { error: e?.message };
        console.error(`[refund-recon] reconciliation failed for refund ${evt.payload?.refund_id}:`, e?.message);
      }

      const patch = { status };
      if (status === "sent") patch.sent_at = new Date().toISOString();
      await db().from("order_notification_outbox").update(patch).eq("id", evt.id);
      results.push({ id: evt.id, order_id: evt.order_id, status, ...detail });
    }

    res.json({ ok: true, reconciled: results.length, results });
  } catch (e) {
    responderErro(res, e);
  }
});

export default outbox;
