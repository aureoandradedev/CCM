/**
 * CCM Pay Sandbox — payment simulator for manual homologation.
 *
 * Controls the mock gateway's in-memory state to simulate a financial
 * institution's admin panel. All payment confirmations flow through the
 * REAL payment processing path (confirmarPedidoPago, webhook, etc.),
 * never direct DB updates.
 *
 * Guards:
 *   - config.sandboxEnabled (pagamentoMock + DEV project)
 *   - Caller must be admin (enforced at route level)
 */
import { config } from "./config.mjs";
import { _mockState } from "./gateway.mjs";
import {
  capturarCartaoAutorizado,
  cancelarCartaoAutorizado,
  estornar,
  webhook,
} from "./pagamentos.mjs";
import { db } from "./supabase.mjs";

export function isSandboxAvailable() {
  return config.sandboxEnabled;
}

function guard() {
  if (!isSandboxAvailable()) {
    throw Object.assign(new Error("Sandbox indisponível neste ambiente."), { status: 403 });
  }
}

const ORDER_COLS =
  "id, code, customer, payment_method, payment_status, payment_provider, order_status, total_centavos, cielo_payment_id, pix_expires_at, card_amount_centavos, card_captured_amount_centavos, refund_status, created_at, paid_at";

export async function listTransactions() {
  guard();
  const { data: orders, error } = await db()
    .from("orders")
    .select(ORDER_COLS)
    .not("cielo_payment_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw new Error(error.message);

  const mockTxs = _mockState.listAll();
  const mockMap = new Map(mockTxs.map((t) => [t.paymentId, t]));

  return (orders || []).map((o) => {
    const mock = mockMap.get(o.cielo_payment_id);
    return {
      orderId: o.id,
      orderCode: o.code,
      customer: o.customer,
      totalCentavos: o.total_centavos,
      paymentMethod: o.payment_method,
      paymentStatus: o.payment_status,
      orderStatus: o.order_status,
      paymentProvider: o.payment_provider,
      cieloPaymentId: o.cielo_payment_id,
      pixExpiresAt: o.pix_expires_at,
      cardAmountCentavos: o.card_amount_centavos,
      cardCapturedAmountCentavos: o.card_captured_amount_centavos,
      refundStatus: o.refund_status,
      createdAt: o.created_at,
      paidAt: o.paid_at,
      mockStatus: mock?.status ?? null,
      mockTipo: mock?.tipo ?? null,
      mockBrand: mock?.brand ?? null,
    };
  });
}

export function getTransaction(paymentId) {
  guard();
  return _mockState.get(paymentId);
}

export async function approvePix(paymentId) {
  guard();
  const tx = _mockState.get(paymentId);
  if (!tx) throw Object.assign(new Error("Transação não encontrada no mock."), { status: 404 });
  if (tx.tipo !== "pix") throw Object.assign(new Error("Transação não é Pix."), { status: 400 });
  if (tx.status === 2) return { ok: true, msg: "Já aprovado (idempotente).", paymentId };

  _mockState.setStatus(paymentId, 2);
  await webhook({ PaymentId: paymentId });

  return { ok: true, paymentId, action: "approved", msg: "Pix aprovado via fluxo real." };
}

export async function rejectPix(paymentId) {
  guard();
  const tx = _mockState.get(paymentId);
  if (!tx) throw Object.assign(new Error("Transação não encontrada no mock."), { status: 404 });
  if (tx.tipo !== "pix") throw Object.assign(new Error("Transação não é Pix."), { status: 400 });

  _mockState.setStatus(paymentId, 3);

  return { ok: true, paymentId, action: "rejected", msg: "Pix rejeitado. Cliente verá status ao consultar." };
}

export async function expirePix(paymentId) {
  guard();
  const tx = _mockState.get(paymentId);
  if (!tx) throw Object.assign(new Error("Transação não encontrada no mock."), { status: 404 });

  _mockState.setStatus(paymentId, 13);

  return { ok: true, paymentId, action: "expired", msg: "Pix expirado. Cliente verá status ao consultar." };
}

export async function approveCard(paymentId) {
  guard();
  const tx = _mockState.get(paymentId);
  if (!tx) throw Object.assign(new Error("Transação não encontrada no mock."), { status: 404 });
  if (tx.tipo !== "cartao") throw Object.assign(new Error("Transação não é cartão."), { status: 400 });
  if (tx.status === 2) return { ok: true, msg: "Já capturado (idempotente).", paymentId };

  const { data: order } = await db()
    .from("orders")
    .select("id, payment_status")
    .eq("cielo_payment_id", paymentId)
    .maybeSingle();

  if (order && (order.payment_status === "autorizado" || tx.status === 1)) {
    const result = await capturarCartaoAutorizado(order.id, { kind: "sandbox" });
    return { ok: true, paymentId, action: "captured", ...result };
  }

  _mockState.setStatus(paymentId, 2);
  return { ok: true, paymentId, action: "approved", msg: "Cartão aprovado." };
}

export async function voidCard(paymentId, reason = "sandbox_void") {
  guard();
  const tx = _mockState.get(paymentId);
  if (!tx) throw Object.assign(new Error("Transação não encontrada no mock."), { status: 404 });
  if (tx.tipo !== "cartao") throw Object.assign(new Error("Transação não é cartão."), { status: 400 });

  const { data: order } = await db()
    .from("orders")
    .select("id, payment_status")
    .eq("cielo_payment_id", paymentId)
    .maybeSingle();

  if (order && (order.payment_status === "autorizado" || tx.status === 1)) {
    const result = await cancelarCartaoAutorizado(order.id, reason, { kind: "sandbox" });
    return { ok: true, paymentId, action: "voided", ...result };
  }

  _mockState.setStatus(paymentId, 10);
  return { ok: true, paymentId, action: "voided", msg: "Autorização cancelada." };
}

export async function reversePayment(paymentId) {
  guard();
  const tx = _mockState.get(paymentId);
  if (!tx) throw Object.assign(new Error("Transação não encontrada no mock."), { status: 404 });

  const { data: order } = await db()
    .from("orders")
    .select("id")
    .eq("cielo_payment_id", paymentId)
    .maybeSingle();
  if (!order) throw Object.assign(new Error("Pedido não encontrado para esta transação."), { status: 400 });

  const result = await estornar(order.id, { kind: "sandbox" });
  _mockState.setStatus(paymentId, 10);

  return { ok: true, paymentId, action: "reversed", ...result };
}

export function getSandboxConfig() {
  guard();
  return {
    ok: true,
    available: true,
    mock: config.pagamentoMock,
    sandboxEnabled: config.sandboxEnabled,
    transactionCount: _mockState.count(),
  };
}
