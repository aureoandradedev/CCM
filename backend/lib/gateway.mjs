/**
 * Gateway de pagamento: Cielo real (lib/cielo.mjs, porte fiel do mercado) ou
 * MOCK para desenvolvimento (PAGAMENTO_MOCK=true): o Pix "paga" sozinho depois
 * de N segundos e o cartão aprova (token contendo "negar" reprova).
 *
 * Sandbox mode (config.sandboxEnabled): Pix stays pending until admin approves;
 * cards always return status 1 (authorized, not captured) so admin can
 * capture/void from the sandbox panel.
 */
import { randomUUID } from "node:crypto";

import * as cielo from "./cielo.mjs";
import { config } from "./config.mjs";

const mockPagamentos = new Map();

function ehMock() {
  return config.pagamentoMock;
}

function ehSandbox() {
  return config.sandboxEnabled;
}

export const _mockState = {
  listAll() {
    const out = [];
    for (const [paymentId, tx] of mockPagamentos) {
      out.push({ paymentId, ...tx });
    }
    out.sort((a, b) => b.criadoEm - a.criadoEm);
    return out;
  },

  get(paymentId) {
    return mockPagamentos.get(paymentId) || null;
  },

  setStatus(paymentId, status) {
    const m = mockPagamentos.get(paymentId);
    if (!m) return false;
    m.status = status;
    m.updatedAt = Date.now();
    return true;
  },

  setOrderId(paymentId, orderId) {
    const m = mockPagamentos.get(paymentId);
    if (!m) return false;
    m.orderId = orderId;
    return true;
  },

  count() {
    return mockPagamentos.size;
  },
};

export const gateway = {
  provider() {
    return ehMock() ? "mock" : "cielo";
  },

  async criarCobrancaPix({ merchantOrderId, amountCentavos, expiracaoSegundos, comprador }) {
    if (ehMock()) {
      const paymentId = `mock-pix-${randomUUID()}`;
      mockPagamentos.set(paymentId, {
        tipo: "pix",
        status: 12,
        criadoEm: Date.now(),
        amount: amountCentavos,
        merchantOrderId,
        comprador: { nome: comprador?.nome, cpf: comprador?.cpf },
        method: "pix",
      });
      return {
        paymentId,
        txid: paymentId.slice(-12),
        qrCodeString: `00020126MOCK${merchantOrderId}5204000053039865406${(amountCentavos / 100).toFixed(2)}5802BR5915MULTIGIRO MOCK6009CACHOEIRO62070503***6304ABCD`,
        qrCodeBase64: "",
        status: 12,
      };
    }
    return cielo.criarCobrancaPix({ merchantOrderId, amountCentavos, expiracaoSegundos, comprador });
  },

  async consultar(paymentId) {
    if (ehMock()) {
      const m = mockPagamentos.get(paymentId);
      if (!m) return { status: 0, amount: null, capturedAmount: null, voidedAmount: null };
      if (m.tipo === "pix" && m.status === 12 && !ehSandbox() && Date.now() - m.criadoEm >= config.pagamentoMockPagoAposSeg * 1000) m.status = 2;
      return { status: m.status, amount: m.amount, capturedAmount: m.status === 2 ? m.amount : null, voidedAmount: m.voidedAmount ?? null };
    }
    return cielo.consultarPagamento(paymentId);
  },

  async criarPagamentoCartao(args) {
    if (ehMock()) {
      const negar = String(args.paymentToken || "").toLowerCase().includes("negar");
      const isDebit = args.tipo === "debito";
      const captureImmediate = isDebit || args.captureImmediate !== false;
      const paymentId = `mock-card-${randomUUID()}`;

      let finalStatus;
      if (ehSandbox()) {
        finalStatus = negar ? 3 : 1;
      } else {
        finalStatus = negar ? 3 : (captureImmediate ? 2 : 1);
      }

      mockPagamentos.set(paymentId, {
        tipo: "cartao",
        status: finalStatus,
        criadoEm: Date.now(),
        amount: args.amountCentavos,
        merchantOrderId: args.merchantOrderId,
        comprador: { nome: args.comprador?.nome, cpf: args.comprador?.cpf },
        method: args.tipo === "debito" ? "cartao-debito" : "cartao-credito",
        brand: args.brand || "Mock",
      });
      return { paymentId, status: finalStatus, returnCode: negar ? "05" : "4", returnMessage: negar ? "Not Authorized" : "Operation Successful" };
    }
    return cielo.criarPagamentoCartao(args);
  },

  async capturarCartao(paymentId, amountCentavos) {
    if (ehMock()) {
      const m = mockPagamentos.get(paymentId);
      if (m) {
        m.status = 2;
        m.capturedAmount = amountCentavos || m.amount;
        m.updatedAt = Date.now();
      }
      return { httpStatus: 200, status: 2, returnCode: "6", returnMessage: "Operation Successful", raw: {} };
    }
    return cielo.capturarCartao(paymentId, amountCentavos);
  },

  async cancelarAutorizacao(paymentId, amountCentavos) {
    if (ehMock()) {
      const m = mockPagamentos.get(paymentId);
      if (m) {
        m.status = 10;
        m.voidedAmount = (m.voidedAmount ?? 0) + (amountCentavos || m.amount);
        m.updatedAt = Date.now();
      }
      return { httpStatus: 200, status: 10, returnCode: "9", returnMessage: "Operation Successful", raw: {} };
    }
    return cielo.cancelarAutorizacao(paymentId, amountCentavos);
  },

  async devolver(paymentId, amountCentavos, opts = {}) {
    if (ehMock()) {
      const m = mockPagamentos.get(paymentId);
      if (m) {
        m.status = 10;
        m.voidedAmount = (m.voidedAmount ?? 0) + (amountCentavos || 0);
        m.updatedAt = Date.now();
      }
      return { httpStatus: 200, status: 10, returnCode: "9", returnMessage: "Operation Successful", raw: {} };
    }
    return cielo.devolverPix(paymentId, amountCentavos, opts);
  },

  async gerarTokenSop() {
    if (ehMock()) return { accessToken: "mock-sop-token", environment: "mock" };
    return cielo.gerarTokenSop();
  },

  async gerarToken3ds() {
    if (ehMock()) return { accessToken: "mock-3ds-token", environment: "mock" };
    return cielo.gerarToken3ds();
  },

  traduzStatus: cielo.traduzStatusCielo,
};
