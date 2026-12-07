/**
 * Cobrança Pix e cartão, webhook, status e estorno — porte do index.js das
 * Cloud Functions do mercado para Supabase. As decisões do lock são as MESMAS
 * (lib/payment-lock.mjs, copiado sem alteração); o que muda é a persistência:
 * em vez de db.runTransaction, um UPDATE condicional (compare-and-set) no JSON
 * `payment_lock`, que o Postgres executa atomicamente.
 */
import { randomUUID } from "node:crypto";

import { config } from "./config.mjs";
import { gateway } from "./gateway.mjs";
import {
  lockAguardandoReconciliacao,
  lockChamandoGateway,
  lockConcluido,
  pagamentoAprovadoPorProvedor,
  pixReutilizavel,
  resolverTransacaoLock,
  sanitizeClientTag,
} from "./payment-lock.mjs";
import { ErroPedido } from "./pedido.mjs";
import { db, registrarEvento } from "./supabase.mjs";
import { lockCcmStockForPayment, getEffectivePixExpiration, confirmCcmStockSale } from "./ccm-payment-lock.mjs";
import { checkResultProtectionGate, useOrderCredit } from "./ccm-economic-protection.mjs";

// ─── Payment Cycle V2 helpers ─────────────────────────────────────────────

async function isPaymentCycleV2() {
  const { data } = await db().rpc("is_ccm_payment_cycle_v2_enabled");
  return data === true;
}

async function recordAttemptV2(orderId, method, idempotencyKey) {
  if (!(await isPaymentCycleV2())) return null;
  const { data, error } = await db().rpc("record_payment_attempt", {
    p_order_id: orderId,
    p_method: method,
    p_idempotency_key: idempotencyKey,
  });
  if (error) {
    console.error("[payment-cycle-v2] record_attempt error:", error.message);
    return null;
  }
  if (!data?.ok) {
    const errMsg = data?.error || "unknown";
    if (errMsg === "max_attempts_reached") {
      throw new ErroPedido(429, "Número máximo de tentativas atingido para este método. Tente outro.");
    }
    if (errMsg === "past_payment_deadline") {
      throw new ErroPedido(410, "Prazo de pagamento expirado.");
    }
    if (errMsg === "past_shipping_cutoff") {
      throw new ErroPedido(410, "Prazo de envio expirado.");
    }
    if (errMsg === "retry_interval_not_elapsed") {
      throw new ErroPedido(429, "Aguarde o intervalo entre tentativas.", { retryAfter: data.retry_after });
    }
    if (errMsg === "not_awaiting_payment" || errMsg === "already_paid") {
      return null;
    }
    console.warn("[payment-cycle-v2] attempt rejected:", errMsg);
    return null;
  }
  return data;
}

async function completeAttemptV2(attemptId, result, providerPaymentId, providerStatus, detail) {
  if (!attemptId) return;
  try {
    await db().rpc("complete_payment_attempt", {
      p_attempt_id: attemptId,
      p_result: result,
      p_provider_payment_id: providerPaymentId || null,
      p_provider_status: providerStatus || null,
      p_result_detail: detail || null,
    });
  } catch (e) {
    console.error("[payment-cycle-v2] complete_attempt error:", e?.message);
  }
}

const CAMPOS_CARTAO_PROIBIDOS = ["cardNumber", "cardnumber", "number", "pan", "cvv", "cvc", "securityCode", "expiration", "expiry", "holder", "cardHolder"];

const ORDER_COLS =
  "id, code, customer, payment_method, payment_status, payment_provider, order_status, total_centavos, pricing_version, cielo_payment_id, txid, pix_qr_code, pix_expires_at, payment_lock, refund_status, card_amount_centavos, card_captured_amount_centavos, paid_at, refund_request_id";

async function carregarPedido(orderId) {
  const { data, error } = await db().from("orders").select(ORDER_COLS).eq("id", orderId).maybeSingle();
  if (error) throw new ErroPedido(500, error.message);
  return data;
}

/** Forma que o lock puro espera (camelCase como no Firestore). */
function paraLock(order) {
  return {
    paymentStatus: order.payment_status,
    paymentLock: order.payment_lock,
    cieloPaymentId: order.cielo_payment_id,
    pixQrCode: order.pix_qr_code,
    pixExpiraEm: order.pix_expires_at ? new Date(order.pix_expires_at).getTime() : 0,
    orderStatus: order.order_status,
  };
}

/* ---------------- lock: compare-and-set no JSON ---------------- */
async function gravarLock(orderId, lockAtual, novoLock) {
  let q = db().from("orders").update({ payment_lock: novoLock }).eq("id", orderId);
  q = lockAtual ? q.eq("payment_lock->>updatedAt", String(lockAtual.updatedAt)) : q.is("payment_lock", null);
  const { data, error } = await q.select("id");
  if (error) throw new ErroPedido(500, error.message);
  return (data || []).length === 1;
}

async function adquirirLockPagamento(orderId, { fluxo, provider, clientTag }) {
  for (let i = 0; i < 3; i++) {
    const order = await carregarPedido(orderId);
    if (!order) return { decisao: { acao: "nao-encontrado" }, order: null };
    const agoraMs = Date.now();
    const { decisao, patch } = resolverTransacaoLock({ order: paraLock(order), agoraMs, lockTtlMs: config.lockTtlMs, orderId, fluxo, provider, clientTag });
    if (!patch) return { decisao, order };
    const ok = await gravarLock(orderId, order.payment_lock, patch.paymentLock);
    if (ok) return { decisao, order: { ...order, payment_lock: patch.paymentLock } };
  }
  return { decisao: { acao: "em-andamento", motivo: "concorrencia" }, order: null };
}

async function atualizarLock(orderId, lock) {
  const { error } = await db().from("orders").update({ payment_lock: lock }).eq("id", orderId);
  if (error) console.warn("[lock] falha ao atualizar", error.message);
}
async function marcarChamandoGateway(orderId, lock, { merchantOrderId, tipo }) {
  const novo = lockChamandoGateway({ atual: lock, merchantOrderId, tipo, agoraMs: Date.now() });
  await atualizarLock(orderId, novo);
  return novo;
}
async function concluirLock(orderId, lock, resultado, cieloPaymentId) {
  const novo = lockConcluido({ atual: lock, resultado, cieloPaymentId, agoraMs: Date.now() });
  await atualizarLock(orderId, novo);
  return novo;
}
async function marcarReconciliacao(orderId, lock, extra = {}) {
  const novo = lockAguardandoReconciliacao({ atual: lock, agoraMs: Date.now() });
  await db().from("orders").update({ payment_lock: novo, needs_payment_review: true, ...extra }).eq("id", orderId);
  return novo;
}

/** Marca pago de forma idempotente e promove aguardando-pagamento → em-separacao. */
export async function confirmarPedidoPago(orderId, extras = {}, actor = { kind: "system" }) {
  const { data, error } = await db()
    .from("orders")
    .update({ ...extras, payment_status: "pago", paid_at: new Date().toISOString() })
    .eq("id", orderId)
    .neq("payment_status", "pago")
    .select("id, order_status");
  if (error) throw new ErroPedido(500, error.message);
  const row = (data || [])[0];
  if (!row) return { promovido: false, jaEstavaPago: true };
  let promovido = false;
  if (row.order_status === "aguardando-pagamento") {
    await db().from("orders").update({ order_status: "em-separacao" }).eq("id", orderId).eq("order_status", "aguardando-pagamento");
    promovido = true;
  }
  await registrarEvento(orderId, "pagamento-confirmado", { ...extras, promovido }, actor);

  // CCM Etapa 5: confirm CCM stock sale (payment_lock → sold + inventory movements)
  try {
    await confirmCcmStockSale(orderId);
  } catch (e) {
    console.error("[ccm-sale] confirm failed:", orderId, e?.message ?? e);
  }

  // Pacote C: record payment fee on the payment_attempt that just succeeded
  try {
    const v2On = await isPaymentCycleV2();
    if (v2On) {
      await db().rpc("record_payment_fee_on_latest_attempt", { p_order_id: orderId });
    }
  } catch (e) {
    console.error("[payment-fee] record fee failed:", orderId, e?.message ?? e);
  }

  // Bloco 3: mark reserved credit as used (audit-only, no balance change)
  try {
    await useOrderCredit(orderId);
  } catch (e) {
    console.error("[economic-protection] use credit failed:", orderId, e?.message ?? e);
  }

  // G9: Create official POs from confirmed supplier_requests (idempotent)
  try {
    await db().rpc("create_official_pos_from_requests", { p_order_id: orderId });
  } catch (e) {
    console.error("[create_official_pos]", orderId, e?.message ?? e);
  }

  // Revogar tokens de acesso guest após pagamento
  try {
    await db().rpc("revoke_order_tokens", { p_order_id: orderId });
  } catch (e) {
    console.error("[revoke_tokens]", orderId, e?.message ?? e);
  }

  return { promovido, jaEstavaPago: false };
}

function guardaPedidoPagavel(order) {
  if (!order) throw new ErroPedido(404, "Pedido não encontrado.");
  if (order.order_status === "cancelado") throw new ErroPedido(409, "Pedido cancelado.");
  if (order.order_status !== "aguardando-pagamento") throw new ErroPedido(409, "Pedido não está liberado para pagamento.");
  if (["estornado", "processando", "incerto"].includes(order.refund_status || "")) throw new ErroPedido(409, "Pedido em estorno.");
  if (Number(order.total_centavos) < 1) throw new ErroPedido(400, "Valor do pedido inválido.");
}

function verificarPricingVersion(order, confirmedPricingVersion) {
  if (confirmedPricingVersion !== undefined && confirmedPricingVersion !== null && Number(confirmedPricingVersion) !== Number(order.pricing_version)) {
    throw new ErroPedido(409, "O valor do pedido foi atualizado. Confira e confirme de novo.", { pricingVersion: order.pricing_version, totalCentavos: order.total_centavos });
  }
}

/* =============================== PIX =============================== */
export async function criarPix({ orderId, clientTag, confirmedPricingVersion }) {
  if (!orderId) throw new ErroPedido(400, "orderId obrigatório.");
  let order = await carregarPedido(orderId);
  guardaPedidoPagavel(order);
  verificarPricingVersion(order, confirmedPricingVersion);

  if (order.payment_status === "pago") return { ok: true, orderId, orderCode: order.code, status: "pago", reaproveitado: true };
  if (pixReutilizavel({ order: paraLock(order), agoraMs: Date.now() })) {
    return { ok: true, orderId, orderCode: order.code, qrCodeString: order.pix_qr_code?.copiaECola || "", qrCodeBase64: order.pix_qr_code?.base64 || "", expiraEm: order.pix_expires_at, reaproveitado: true };
  }

  // Pacote A: record payment attempt V2 (enforces limits, deadline, cutoff)
  const pixIdemKey = `${orderId}:pix:${Date.now()}`;
  const attemptV2 = await recordAttemptV2(orderId, "pix", pixIdemKey);

  // CCM Etapa 4: lock CCM stock BEFORE payment lock (throws on shortfall)
  await lockCcmStockForPayment(orderId);

  // Bloco 3: check result protection gate (throws if pending/rejected)
  await checkResultProtectionGate(orderId);

  // CCM Etapa 4: cap Pix expiration to fit within CCM lock TTL
  const pixExpiracaoEfetivo = await getEffectivePixExpiration(config.pixExpiracaoSegundos);

  const { decisao, order: travado } = await adquirirLockPagamento(orderId, { fluxo: "pix", provider: "pix", clientTag: sanitizeClientTag(clientTag) });
  if (decisao.acao === "nao-encontrado") throw new ErroPedido(404, "Pedido não encontrado.");
  if (decisao.acao === "ja-pago") return { ok: true, orderId, orderCode: order.code, status: "pago", reaproveitado: true };
  if (decisao.acao === "em-andamento") throw new ErroPedido(409, "Pagamento em processamento. Aguarde alguns segundos.");
  if (decisao.acao === "ambiguo") throw new ErroPedido(409, "Pagamento em verificação. Fale com a televendas.", { emVerificacao: true });
  if (decisao.acao === "recuperar") {
    const c = await gateway.consultar(decisao.cieloPaymentId);
    if (pagamentoAprovadoPorProvedor(c.status, "pix")) {
      await confirmarPedidoPago(orderId, { payment_provider: gateway.provider(), cielo_payment_id: decisao.cieloPaymentId });
      await concluirLock(orderId, travado.payment_lock, "pago", decisao.cieloPaymentId);
      await completeAttemptV2(attemptV2?.attempt_id, "approved", decisao.cieloPaymentId);
      return { ok: true, orderId, orderCode: order.code, status: "pago", recuperado: true };
    }
    await concluirLock(orderId, travado.payment_lock, "negado", decisao.cieloPaymentId);
    await completeAttemptV2(attemptV2?.attempt_id, "denied", decisao.cieloPaymentId);
    return criarPix({ orderId, clientTag, confirmedPricingVersion });
  }

  order = travado;
  let lock = await marcarChamandoGateway(orderId, order.payment_lock, { merchantOrderId: order.code, tipo: "pix" });
  let cobranca;
  try {
    cobranca = await gateway.criarCobrancaPix({
      merchantOrderId: order.code,
      amountCentavos: order.total_centavos,
      expiracaoSegundos: pixExpiracaoEfetivo,
      comprador: { nome: order.customer?.name, cpf: order.customer?.document },
    });
  } catch (e) {
    console.error("[pix] erro no gateway:", e?.response?.data || e.message);
    await marcarReconciliacao(orderId, lock);
    await completeAttemptV2(attemptV2?.attempt_id, "error", null, null, { error: e?.message });
    throw new ErroPedido(409, "Não foi possível gerar o Pix agora. Tente de novo em instantes.", { emVerificacao: true });
  }

  const expiraEm = new Date(Date.now() + pixExpiracaoEfetivo * 1000).toISOString();
  await db()
    .from("orders")
    .update({
      payment_provider: gateway.provider() === "mock" ? "mock" : "cielo2",
      payment_method: "pix",
      cielo_payment_id: cobranca.paymentId,
      txid: cobranca.txid,
      pix_qr_code: { copiaECola: cobranca.qrCodeString, base64: cobranca.qrCodeBase64 },
      pix_expires_at: expiraEm,
      pix_amount_centavos: order.total_centavos,
    })
    .eq("id", orderId);
  await concluirLock(orderId, lock, "pix-gerado", cobranca.paymentId);
  await registrarEvento(orderId, "pix-gerado", { paymentId: cobranca.paymentId, expiraEm });

  return { ok: true, orderId, orderCode: order.code, qrCodeString: cobranca.qrCodeString, qrCodeBase64: cobranca.qrCodeBase64, expiraEm, attemptId: attemptV2?.attempt_id };
}

export async function statusPix(orderId) {
  const order = await carregarPedido(orderId);
  if (!order) throw new ErroPedido(404, "Pedido não encontrado.");
  if (order.payment_status === "pago") return { ok: true, status: "pago" };
  if (!order.cielo_payment_id) throw new ErroPedido(400, "Pedido sem cobrança Pix.");
  if (["estornado", "processando", "incerto"].includes(order.refund_status || "")) return { ok: true, status: "estornado" };
  const c = await gateway.consultar(order.cielo_payment_id);
  const status = gateway.traduzStatus(c.status);
  if (status === "pago") {
    await confirmarPedidoPago(orderId, {}, { kind: "system" });
    return { ok: true, status: "pago" };
  }
  return { ok: true, status };
}

/** Webhook Cielo: nunca confia no corpo; reconsulta. Sempre 200. */
export async function webhook(body) {
  const paymentId = String(body?.PaymentId || body?.paymentId || "").trim();
  if (!paymentId) return;
  try {
    const c = await gateway.consultar(paymentId);
    if (!pagamentoAprovadoPorProvedor(c.status, "pix")) return;
    const { data: order } = await db().from("orders").select("id, payment_status, refund_status").eq("cielo_payment_id", paymentId).limit(1).maybeSingle();
    if (!order) return;
    if (["estornado", "processando", "incerto"].includes(order.refund_status || "")) return;
    if (order.payment_status !== "pago") {
      await confirmarPedidoPago(order.id, {}, { kind: "webhook" });
      // Pacote A: complete any active payment attempt for this order
      try {
        const { data: activeAttempt } = await db()
          .from("payment_attempts")
          .select("id")
          .eq("order_id", order.id)
          .eq("status", "active")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (activeAttempt) {
          await completeAttemptV2(activeAttempt.id, "approved", paymentId);
        }
      } catch (e2) {
        console.warn("[webhook] attempt complete error:", e2?.message);
      }
    }
  } catch (e) {
    console.error("[webhook] erro:", e?.response?.data || e.message);
  }
}

/* =============================== CARTÃO =============================== */
export async function cobrarCartao(body) {
  for (const k of Object.keys(body || {})) {
    if (CAMPOS_CARTAO_PROIBIDOS.includes(k)) throw new ErroPedido(400, "Dados de cartão não podem ser enviados ao servidor.");
  }
  const { orderId, tipo, paymentToken, brand, dados3ds, clientTag, confirmedPricingVersion } = body || {};
  if (!orderId) throw new ErroPedido(400, "orderId obrigatório.");
  if (!["credito", "debito"].includes(tipo)) throw new ErroPedido(400, "Tipo de cartão inválido.");
  if (!paymentToken) throw new ErroPedido(400, "Token do cartão ausente.");
  if (tipo === "debito" && !dados3ds) throw new ErroPedido(400, "Débito exige autenticação 3DS.");

  let order = await carregarPedido(orderId);
  guardaPedidoPagavel(order);
  verificarPricingVersion(order, confirmedPricingVersion);
  if (order.payment_status === "pago") return { ok: true, orderId, orderCode: order.code, status: "pago", reaproveitado: true };
  if (order.payment_status === "autorizado") return { ok: true, orderId, orderCode: order.code, status: "autorizado", reaproveitado: true };

  // Pacote A: record payment attempt V2 (enforces limits, deadline, cutoff)
  const cardMethod = tipo === "debito" ? "cartao-debito" : "cartao-credito";
  const cardIdemKey = `${orderId}:${cardMethod}:${Date.now()}`;
  const cardAttemptV2 = await recordAttemptV2(orderId, cardMethod, cardIdemKey);

  // Pacote A: authorize-only for credit cards when V2 is active
  const v2Active = await isPaymentCycleV2();
  const authorizeOnly = v2Active && tipo === "credito";

  // CCM Etapa 4: lock CCM stock BEFORE payment lock (throws on shortfall)
  await lockCcmStockForPayment(orderId);

  // Bloco 3: check result protection gate (throws if pending/rejected)
  await checkResultProtectionGate(orderId);

  const { decisao, order: travado } = await adquirirLockPagamento(orderId, { fluxo: "cartao", provider: "cartao", clientTag: sanitizeClientTag(clientTag) });
  if (decisao.acao === "nao-encontrado") throw new ErroPedido(404, "Pedido não encontrado.");
  if (decisao.acao === "ja-pago") return { ok: true, orderId, orderCode: order.code, status: "pago", reaproveitado: true };
  if (decisao.acao === "em-andamento") throw new ErroPedido(409, "Pagamento em processamento. Aguarde alguns segundos.");
  if (decisao.acao === "ambiguo") throw new ErroPedido(409, "Pagamento em verificação. Fale com a televendas antes de tentar de novo.", { emVerificacao: true });
  if (decisao.acao === "recuperar") {
    const c = await gateway.consultar(decisao.cieloPaymentId);
    if (pagamentoAprovadoPorProvedor(c.status, "cartao")) {
      if (authorizeOnly && Number(c.status) === 1) {
        await confirmarPedidoAutorizado(orderId, {
          payment_provider: gateway.provider(),
          cielo_payment_id: decisao.cieloPaymentId,
          card_amount_centavos: order.total_centavos,
        });
        await concluirLock(orderId, travado.payment_lock, "autorizado", decisao.cieloPaymentId);
        await completeAttemptV2(cardAttemptV2?.attempt_id, "authorized", decisao.cieloPaymentId);
        return { ok: true, orderId, orderCode: order.code, status: "autorizado", recuperado: true };
      }
      await confirmarPedidoPago(orderId, { payment_provider: gateway.provider(), payment_method: `cartao-${travado.payment_lock?.tipo || tipo}`, cielo_payment_id: decisao.cieloPaymentId, card_amount_centavos: order.total_centavos });
      await concluirLock(orderId, travado.payment_lock, "pago", decisao.cieloPaymentId);
      await completeAttemptV2(cardAttemptV2?.attempt_id, "approved", decisao.cieloPaymentId);
      return { ok: true, orderId, orderCode: order.code, status: "pago", recuperado: true };
    }
    await concluirLock(orderId, travado.payment_lock, "negado", decisao.cieloPaymentId);
    await completeAttemptV2(cardAttemptV2?.attempt_id, "denied", decisao.cieloPaymentId);
    return cobrarCartao(body);
  }

  order = travado;
  const lock = await marcarChamandoGateway(orderId, order.payment_lock, { merchantOrderId: order.code, tipo });
  let venda;
  try {
    venda = await gateway.criarPagamentoCartao({
      merchantOrderId: order.code,
      amountCentavos: order.total_centavos,
      comprador: { nome: order.customer?.name, cpf: order.customer?.document },
      tipo,
      paymentToken,
      brand,
      dados3ds,
      captureImmediate: !authorizeOnly,
    });
  } catch (e) {
    console.error("[cartao] erro no gateway:", e?.response?.data || e.message);
    await marcarReconciliacao(orderId, lock);
    await completeAttemptV2(cardAttemptV2?.attempt_id, "error", null, null, { error: e?.message });
    throw new ErroPedido(409, "Não foi possível concluir a cobrança. Não tente de novo antes de conferir com a televendas.", { emVerificacao: true });
  }

  // Authorize-only: Status 1 = authorized (hold placed, not captured)
  if (authorizeOnly && Number(venda.status) === 1) {
    await confirmarPedidoAutorizado(orderId, {
      payment_provider: gateway.provider(),
      cielo_payment_id: venda.paymentId,
      card_amount_centavos: order.total_centavos,
      card_return_code: String(venda.returnCode ?? ""),
      card_return_message: String(venda.returnMessage ?? ""),
    });
    await concluirLock(orderId, lock, "autorizado", venda.paymentId);
    await completeAttemptV2(cardAttemptV2?.attempt_id, "authorized", venda.paymentId, String(venda.status));
    return { ok: true, orderId, orderCode: order.code, status: "autorizado" };
  }

  if (pagamentoAprovadoPorProvedor(venda.status, "cartao")) {
    await confirmarPedidoPago(orderId, {
      payment_provider: gateway.provider(),
      payment_method: `cartao-${tipo}`,
      cielo_payment_id: venda.paymentId,
      card_amount_centavos: order.total_centavos,
      card_return_code: String(venda.returnCode ?? ""),
      card_return_message: String(venda.returnMessage ?? ""),
    });
    await concluirLock(orderId, lock, "pago", venda.paymentId);
    await completeAttemptV2(cardAttemptV2?.attempt_id, "approved", venda.paymentId, String(venda.status));
    return { ok: true, orderId, orderCode: order.code, status: "pago" };
  }

  await db()
    .from("orders")
    .update({ payment_status: "negado", payment_provider: gateway.provider(), cielo_payment_id: venda.paymentId, card_return_code: String(venda.returnCode ?? ""), card_return_message: String(venda.returnMessage ?? "") })
    .eq("id", orderId);
  await concluirLock(orderId, lock, "negado", venda.paymentId);
  await completeAttemptV2(cardAttemptV2?.attempt_id, "denied", venda.paymentId, String(venda.status), { returnCode: venda.returnCode, returnMessage: venda.returnMessage });
  await registrarEvento(orderId, "cartao-negado", { returnCode: venda.returnCode, returnMessage: venda.returnMessage });
  throw new ErroPedido(402, "Pagamento não autorizado pela operadora. Confira os dados ou use outro cartão.", { returnCode: venda.returnCode });
}

/* ============= AUTHORIZE-ONLY: confirm, capture, void ============= */

async function confirmarPedidoAutorizado(orderId, extras = {}) {
  const { data, error } = await db().rpc("confirm_card_authorized", {
    p_order_id: orderId,
    p_cielo_payment_id: extras.cielo_payment_id || null,
    p_amount_centavos: extras.card_amount_centavos || 0,
  });
  if (error) {
    console.error("[authorize] RPC error:", error.message);
    throw new ErroPedido(500, error.message);
  }
  if (!data?.ok && data?.error !== 'flag_off') {
    throw new ErroPedido(500, data?.error || "confirm_card_authorized failed");
  }

  // Update remaining fields that the RPC doesn't handle
  await db().from("orders").update({
    payment_provider: extras.payment_provider || gateway.provider(),
    payment_method: "cartao-credito",
    card_return_code: extras.card_return_code || null,
    card_return_message: extras.card_return_message || null,
  }).eq("id", orderId);

  // CCM Etapa 5: confirm CCM stock sale (payment_lock → sold + inventory movements)
  try { await confirmCcmStockSale(orderId); } catch (e) {
    console.error("[ccm-sale] confirm on authorize:", orderId, e?.message ?? e);
  }

  // Create official POs from confirmed supplier requests
  try { await db().rpc("create_official_pos_from_requests", { p_order_id: orderId }); } catch (e) {
    console.error("[create_official_pos] on authorize:", orderId, e?.message ?? e);
  }

  // Revoke guest tokens
  try { await db().rpc("revoke_order_tokens", { p_order_id: orderId }); } catch (e) {
    console.error("[revoke_tokens] on authorize:", orderId, e?.message ?? e);
  }
}

export async function capturarCartaoAutorizado(orderId, actor = null) {
  const order = await carregarPedido(orderId);
  if (!order) throw new ErroPedido(404, "Pedido não encontrado.");
  if (order.payment_status !== "autorizado") throw new ErroPedido(409, "Pedido não está autorizado para captura.");
  if (!order.cielo_payment_id) throw new ErroPedido(422, "Pedido sem PaymentId de autorização.");

  // Pacote C: compute final_customer_payable for partial capture
  let captureAmount;
  try {
    const { data: payable } = await db().rpc("compute_final_customer_payable", { p_order_id: orderId });
    captureAmount = payable ? Number(payable) : null;
  } catch (e) {
    console.warn("[capture] compute_final_customer_payable failed, falling back:", e?.message);
    captureAmount = null;
  }
  if (!captureAmount || captureAmount <= 0) {
    captureAmount = Number(order.card_amount_centavos || order.total_centavos);
  }

  let result;
  try {
    result = await gateway.capturarCartao(order.cielo_payment_id, captureAmount);
  } catch (e) {
    console.error("[capture] gateway error:", e?.response?.data || e.message);
    throw new ErroPedido(502, "Falha ao capturar o pagamento na operadora.", { error: e.message });
  }

  if (Number(result.status) !== 2) {
    console.error("[capture] unexpected status:", result);
    throw new ErroPedido(502, "Captura não confirmada pela operadora.", { status: result.status, returnCode: result.returnCode });
  }

  // Mark as captured in DB (Pacote C: new signature with p_captured_amount)
  const { data: rpcResult, error } = await db().rpc("capture_card_payment", {
    p_order_id: orderId,
    p_captured_amount: captureAmount,
    p_actor_id: actor?.id || null,
  });
  if (error) throw new ErroPedido(500, error.message);

  // Update payment attempt: authorized → approved
  try {
    await db().from("payment_attempts")
      .update({ result: "approved", captured_at: new Date().toISOString() })
      .eq("order_id", orderId)
      .eq("result", "authorized")
      .eq("method", "cartao-credito");
  } catch (e) {
    console.error("[capture] payment_attempt update:", e?.message);
  }

  // Pacote C: record payment fee on the attempt
  try {
    const v2On = await isPaymentCycleV2();
    if (v2On) {
      await db().rpc("record_payment_fee_on_latest_attempt", { p_order_id: orderId });
    }
  } catch (e) {
    console.error("[payment-fee] record fee on capture:", orderId, e?.message ?? e);
  }

  // Bloco 3: mark reserved credit as used
  try { await useOrderCredit(orderId); } catch (e) {
    console.error("[economic-protection] use credit on capture:", orderId, e?.message ?? e);
  }

  return { ok: true, orderId, status: "pago", captured: true, capturedAmount: captureAmount };
}

export async function cancelarCartaoAutorizado(orderId, reason = "supply_failed", actor = null) {
  const order = await carregarPedido(orderId);
  if (!order) throw new ErroPedido(404, "Pedido não encontrado.");
  if (order.payment_status !== "autorizado") throw new ErroPedido(409, "Pedido não está autorizado para cancelamento.");
  if (!order.cielo_payment_id) throw new ErroPedido(422, "Pedido sem PaymentId de autorização.");

  const amount = Number(order.card_amount_centavos || order.total_centavos);

  let result;
  try {
    result = await gateway.cancelarAutorizacao(order.cielo_payment_id, amount);
  } catch (e) {
    console.error("[void] gateway error:", e?.response?.data || e.message);
    throw new ErroPedido(502, "Falha ao cancelar autorização na operadora.", { error: e.message });
  }

  if (![10, 11].includes(Number(result.status))) {
    console.error("[void] unexpected status:", result);
    throw new ErroPedido(502, "Cancelamento não confirmado pela operadora.", { status: result.status });
  }

  const { error } = await db().rpc("void_card_authorization", {
    p_order_id: orderId,
    p_reason: reason,
    p_actor_id: actor?.id || null,
  });
  if (error) throw new ErroPedido(500, error.message);

  // Update payment attempt: authorized → voided
  try {
    await db().from("payment_attempts")
      .update({ result: "voided", voided_at: new Date().toISOString() })
      .eq("order_id", orderId)
      .eq("result", "authorized")
      .eq("method", "cartao-credito");
  } catch (e) {
    console.error("[void] payment_attempt update:", e?.message);
  }

  return { ok: true, orderId, status: "cancelado", voided: true };
}

export async function tokenSop() {
  const t = await gateway.gerarTokenSop();
  if (!t.accessToken) throw new ErroPedido(502, "Cielo não devolveu o token de sessão.");
  return { ok: true, ...t };
}
export async function token3ds() {
  const t = await gateway.gerarToken3ds();
  if (!t.accessToken) throw new ErroPedido(502, "Cielo não devolveu o token 3DS.");
  return { ok: true, ...t };
}

/* =============================== ESTORNO (admin/auto) =============================== */

/**
 * Legacy full-refund via orders.refund_status (admin-only, card-only).
 * Kept for backward compatibility when Pacote C flag is OFF.
 */
async function estornarLegacy(orderId, admin) {
  const order = await carregarPedido(orderId);
  if (!order) throw new ErroPedido(404, "Pedido não encontrado.");
  if (order.refund_status === "estornado") return { ok: true, refundStatus: "estornado", msg: "Já estornado." };
  if (order.refund_status === "processando") throw new ErroPedido(409, "Estorno em andamento.");
  if (order.payment_status !== "pago") throw new ErroPedido(422, "Só é possível estornar pedido pago.");
  if (!["cielo", "mock"].includes(order.payment_provider || "")) throw new ErroPedido(422, "Estorno automático só para cartão Cielo.");
  if (!/^cartao-(credito|debito)$/.test(order.payment_method || "")) throw new ErroPedido(422, "Estorno automático só para cartão.");
  if (!order.cielo_payment_id) throw new ErroPedido(422, "Pedido sem PaymentId.");
  const amount = Number(order.card_amount_centavos || order.total_centavos);
  if (!(amount > 0)) throw new ErroPedido(422, "Valor inválido para estorno.");

  const refundRequestId = randomUUID();
  const { data: claim } = await db()
    .from("orders")
    .update({ refund_status: "processando", refund_request_id: refundRequestId })
    .eq("id", orderId)
    .or("refund_status.is.null,refund_status.eq.falhou")
    .select("id");
  if (!claim?.length) throw new ErroPedido(409, "Estorno já em processamento.");

  let refundStatus = "incerto";
  let detalhe = {};
  try {
    const r = await gateway.devolver(order.cielo_payment_id, amount, { requestId: refundRequestId });
    detalhe = { status: r.status, returnCode: r.returnCode, returnMessage: r.returnMessage };
    if (Number(r.status) === 10 || Number(r.status) === 11) refundStatus = "estornado";
    else if (Number(r.status) === 2) refundStatus = "falhou";
  } catch (e) {
    try {
      const c = await gateway.consultar(order.cielo_payment_id);
      detalhe = { reconsulta: c.status, erro: e.message };
      if (Number(c.status) === 10 || Number(c.status) === 11) refundStatus = "estornado";
      else if (Number(c.status) === 2) refundStatus = "falhou";
    } catch (e2) {
      detalhe = { erro: e.message, erroReconsulta: e2.message };
    }
  }

  await db()
    .from("orders")
    .update({
      refund_status: refundStatus,
      refund_confirmed_at: refundStatus === "estornado" ? new Date().toISOString() : null,
      payment_status: refundStatus === "estornado" ? "estornado" : order.payment_status,
    })
    .eq("id", orderId);
  await registrarEvento(orderId, refundStatus === "estornado" ? "estorno-sucesso" : "estorno-falha", { refundRequestId, refundStatus, ...detalhe }, { kind: "admin", id: admin?.id });

  if (refundStatus !== "estornado") throw new ErroPedido(502, refundStatus === "falhou" ? "A operadora recusou o estorno." : "Resultado do estorno incerto. Confira no painel da Cielo.", { refundStatus });
  return { ok: true, refundStatus };
}

/**
 * Pacote C: execute a single refund (from the refunds table) via gateway.
 * Called by outbox processor for each claimed refund row.
 */
export async function executeRefund(refundId) {
  if (!refundId) throw new ErroPedido(400, "refundId obrigatório.");

  const { data: refundRow } = await db()
    .from("refunds")
    .select("id, order_id, provider_payment_id, amount_centavos, status, seq")
    .eq("id", refundId)
    .single();
  if (!refundRow) throw new ErroPedido(404, "Refund row not found.");
  if (refundRow.status !== "requested") {
    return { ok: refundRow.status === "completed", refundId, status: refundRow.status, msg: "Already processed." };
  }

  // Get current VoidedAmount from provider for baseline tracking
  let baselineVoided = null;
  try {
    const consultation = await gateway.consultar(refundRow.provider_payment_id);
    baselineVoided = consultation.voidedAmount ?? 0;
  } catch (e) {
    console.warn("[refund] baseline consultation failed:", e?.message);
  }

  // Transition requested → processing (records baseline, enforces partial unique index)
  const { data: procResult, error: procErr } = await db().rpc("mark_refund_processing", {
    p_refund_id: refundId,
    p_provider_voided_before: baselineVoided,
  });
  if (procErr) throw new ErroPedido(500, procErr.message);
  if (!procResult?.ok) {
    if (procResult?.error === "invalid_transition") {
      return { ok: false, refundId, status: "skip", msg: "Refund already in progress." };
    }
    throw new ErroPedido(409, procResult?.error || "Cannot start refund processing.");
  }

  // Execute the void/refund at the gateway
  let providerResult = {};
  let finalStatus = "uncertain";
  try {
    const r = await gateway.devolver(refundRow.provider_payment_id, refundRow.amount_centavos, { requestId: randomUUID() });
    providerResult = { status: r.status, returnCode: r.returnCode, returnMessage: r.returnMessage };
    if (Number(r.status) === 10 || Number(r.status) === 11) finalStatus = "completed";
    else if (Number(r.status) === 2 || Number(r.status) === 3) finalStatus = "failed";
  } catch (e) {
    try {
      const c = await gateway.consultar(refundRow.provider_payment_id);
      providerResult = { reconsulta: c.status, erro: e.message, voidedAmount: c.voidedAmount };
      if (Number(c.status) === 10 || Number(c.status) === 11) finalStatus = "completed";
      else if (Number(c.status) === 2) finalStatus = "failed";
    } catch (e2) {
      providerResult = { erro: e.message, erroReconsulta: e2.message };
    }
  }

  if (finalStatus === "completed") {
    const { error } = await db().rpc("mark_refund_completed", {
      p_refund_id: refundId,
      p_provider_refund_id: null,
      p_provider_data: providerResult,
    });
    if (error) console.error("[refund] mark_refund_completed error:", error.message);
  } else if (finalStatus === "failed") {
    const { error } = await db().rpc("mark_refund_failed", {
      p_refund_id: refundId,
      p_error: providerResult.returnMessage || providerResult.erro || "Gateway rejected refund",
    });
    if (error) console.error("[refund] mark_refund_failed error:", error.message);
  } else {
    // uncertain: mark and let reconciliation pick it up
    const { error } = await db().rpc("mark_refund_uncertain", {
      p_refund_id: refundId,
      p_reason: "Gateway response ambiguous: " + JSON.stringify(providerResult).slice(0, 200),
    });
    if (error) console.error("[refund] mark_refund_uncertain error:", error.message);
  }

  await registrarEvento(refundRow.order_id, finalStatus === "completed" ? "refund-completed" : "refund-attempt",
    { refundId, amount: refundRow.amount_centavos, seq: refundRow.seq, ...providerResult },
    { kind: "system" });

  return { ok: finalStatus === "completed", refundId, status: finalStatus, ...providerResult };
}

/**
 * Public estornar: routes to legacy or Pacote C depending on flag.
 */
export async function estornar(orderId, admin) {
  if (!orderId) throw new ErroPedido(400, "orderId obrigatório.");

  // Check if Pacote C refunds table is active
  let usePacoteC = false;
  try {
    const { data } = await db().rpc("is_ccm_payment_cycle_v2_enabled");
    usePacoteC = data === true;
  } catch { /* flag OFF or missing = legacy */ }

  if (!usePacoteC) return estornarLegacy(orderId, admin);

  // Pacote C: admin-initiated refund creates obligation via auto_detect or manual claim
  const order = await carregarPedido(orderId);
  if (!order) throw new ErroPedido(404, "Pedido não encontrado.");
  if (order.payment_status !== "pago" && order.payment_status !== "autorizado") {
    throw new ErroPedido(422, "Só é possível estornar pedido pago ou autorizado.");
  }
  if (!order.cielo_payment_id) throw new ErroPedido(422, "Pedido sem PaymentId.");

  // Try auto-detect first (uses compute_refund_due)
  const { data: detectResult, error: detectErr } = await db().rpc("auto_detect_refund_due", { p_order_id: orderId });
  if (detectErr) throw new ErroPedido(500, detectErr.message);

  if (detectResult?.refund_due > 0 && detectResult?.action === "claimed") {
    const claimResult = detectResult.claim_result;
    await registrarEvento(orderId, "refund-obligation-created",
      { refundId: claimResult?.refund_id, amount: detectResult.refund_due, source: "admin" },
      { kind: "admin", id: admin?.id });
    return { ok: true, refundId: claimResult?.refund_id, amount: detectResult.refund_due, status: "requested" };
  }

  // No auto-detected refund due — try manual full refund
  const effectivelyPaid = order.card_captured_amount_centavos || order.total_centavos;
  if (!effectivelyPaid || effectivelyPaid <= 0) {
    return { ok: true, refundStatus: "no_refund_due", msg: "Sem valor a estornar." };
  }

  const { data: claimResult, error: claimErr } = await db().rpc("claim_refund", {
    p_order_id: orderId,
    p_amount_centavos: effectivelyPaid,
    p_source_type: "manual",
    p_source_id: admin?.id || null,
    p_source_idempotency_key: `${orderId}:manual:${admin?.id || "system"}:${Date.now()}`,
  });
  if (claimErr) throw new ErroPedido(500, claimErr.message);
  if (!claimResult?.ok) {
    if (claimResult?.idempotent) return { ok: true, refundId: claimResult.refund_id, status: "already_requested" };
    throw new ErroPedido(409, claimResult?.error || "Falha ao criar obrigação de estorno.");
  }

  await registrarEvento(orderId, "refund-obligation-created",
    { refundId: claimResult.refund_id, amount: effectivelyPaid, source: "admin" },
    { kind: "admin", id: admin?.id });

  return { ok: true, refundId: claimResult.refund_id, amount: effectivelyPaid, status: "requested" };
}

/**
 * Pacote C: reconcile an uncertain refund by checking VoidedAmount at the provider.
 * Called by outbox processor for refund_reconciliation_required events.
 */
export async function reconcileRefund(refundId) {
  if (!refundId) throw new ErroPedido(400, "refundId obrigatório.");

  const { data: refundRow } = await db()
    .from("refunds")
    .select("id, order_id, provider_payment_id, amount_centavos, status, provider_expected_after_centavos")
    .eq("id", refundId)
    .single();
  if (!refundRow) throw new ErroPedido(404, "Refund row not found.");
  if (!["uncertain", "processing"].includes(refundRow.status)) {
    return { ok: true, refundId, status: refundRow.status, msg: "Not in reconcilable state." };
  }

  let actualVoided = null;
  let providerData = {};
  try {
    const c = await gateway.consultar(refundRow.provider_payment_id);
    actualVoided = c.voidedAmount ?? 0;
    providerData = { status: c.status, amount: c.amount, capturedAmount: c.capturedAmount, voidedAmount: c.voidedAmount };
  } catch (e) {
    console.error("[reconcile] consultation failed:", e?.message);
    throw new ErroPedido(502, "Falha ao consultar o pagamento para reconciliação.", { error: e.message });
  }

  const { data: result, error } = await db().rpc("reconcile_refund", {
    p_refund_id: refundId,
    p_actual_voided_amount: actualVoided,
    p_provider_data: providerData,
  });
  if (error) throw new ErroPedido(500, error.message);

  return { ok: true, refundId, ...result };
}
