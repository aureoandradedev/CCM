/**
 * Tests: Payment Cycle V2 — Pacote A pure rules.
 *
 * Ported from gestor's ccm-regras-testes/test/decisoes.test.mjs.
 * Each example from the spec documents MUST pass.
 */
import { describe, it, expect } from "vitest";
import {
  chamadaReserva,
  dataPior,
  frete,
  vencimento,
  fechamento,
  prazoPagamento,
  entregaParte,
  travaTotal,
  attemptExpiration,
  retryEarliestStart,
  canStartAttempt,
  DEFAULT_CONFIG,
  DEFAULT_ATTEMPT_CONFIG,
} from "../payment-cycle";

const h = (s: string) => +s.slice(0, 2) * 60 + +s.slice(3);
const envio = h("13:30"); // 810

// ═══════════════════════════════════════════════════════════════════════════
// Decisões 3/4: chamadaReserva — timing do backup supplier
// ═══════════════════════════════════════════════════════════════════════════

describe("Decisão 3/4: chamadaReserva (supplier backup timing)", () => {
  it("pedido 09:00 → reserva 09:50 (full T=50)", () => {
    expect(chamadaReserva(h("09:00"), envio)).toBe(h("09:50"));
  });

  it("pedido 12:00 → reserva 12:50 (limite 13:10)", () => {
    expect(chamadaReserva(h("12:00"), envio)).toBe(h("12:50"));
  });

  it("pedido 12:30 → reserva 12:50 (principal teve 20min, piso)", () => {
    // 12:30 + 50 = 13:20, but limite = 13:10 → try piso: 12:30 + 20 = 12:50 ≤ 13:10 ✓
    expect(chamadaReserva(h("12:30"), envio)).toBe(h("12:50"));
  });

  it("pedido 12:50 → reserva 13:10 (exatamente no limite)", () => {
    // 12:50 + 20 = 13:10 = limite (13:30-20) → exactly at limit
    expect(chamadaReserva(h("12:50"), envio)).toBe(h("13:10"));
  });

  it("pedido 13:20 → sem backup (só o principal)", () => {
    // 13:20 + 20 = 13:40 > 13:10 → null
    expect(chamadaReserva(h("13:20"), envio)).toBeNull();
  });

  it("pedido very early: 07:00 → reserva 07:50", () => {
    expect(chamadaReserva(h("07:00"), envio)).toBe(h("07:50"));
  });

  it("envio 14:00 and pedido 13:21 → 13:40 OK if piso fits", () => {
    const envio14 = h("14:00"); // limite = 13:40
    // 13:21 + 50 = 14:11 > 13:40, try piso: 13:21 + 20 = 13:41 > 13:40 → null
    expect(chamadaReserva(h("13:21"), envio14)).toBeNull();
    // 13:20 + 20 = 13:40 = limite → OK
    expect(chamadaReserva(h("13:20"), envio14)).toBe(h("13:40"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Decisão 7: dataPior
// ═══════════════════════════════════════════════════════════════════════════

describe("Decisão 7: dataPior (worse date decision)", () => {
  it("mesma data → troca sem avisar", () => {
    expect(dataPior({ mesmaData: true })).toBe("troca_sem_avisar");
  });

  it("sem resposta → nova data", () => {
    expect(dataPior({ mesmaData: false, resposta: null })).toBe("nova_data");
  });

  it("retirar → retira item", () => {
    expect(dataPior({ mesmaData: false, resposta: "retirar" })).toBe("retira_item");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Decisão 8: frete (proration)
// ═══════════════════════════════════════════════════════════════════════════

describe("Decisão 8: frete (freight proration)", () => {
  it("R$100 rateado 60/40; pedido B resultado < parte → autorizar", () => {
    const r = frete(100, [
      { id: "A", custo: 600, resultado: 200 },
      { id: "B", custo: 400, resultado: 32 },
    ]);
    expect(r).toEqual([
      { id: "A", parte: 60, autorizar: false },
      { id: "B", parte: 40, autorizar: true },
    ]);
  });

  it("single supplier gets full freight", () => {
    const r = frete(50, [{ id: "X", custo: 1000, resultado: 100 }]);
    expect(r).toEqual([{ id: "X", parte: 50, autorizar: false }]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Decisão 9: vencimento (payment attempt expiration)
// ═══════════════════════════════════════════════════════════════════════════

describe("Decisão 9: vencimento (attempt expiration)", () => {
  it("Pix gerado 13:25 com 4min vence 13:29", () => {
    expect(vencimento(h("13:25"), 4, envio)).toBe(h("13:29"));
  });

  it("2ª chance não passa de 13:30 (envio)", () => {
    expect(vencimento(h("13:29"), 6, envio)).toBe(envio);
  });

  it("Pix gerado 09:00 com 4min vence 09:04 (not capped)", () => {
    expect(vencimento(h("09:00"), 4, envio)).toBe(h("09:04"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Decisão 10: fechamento (bank reconciliation at cutoff)
// ═══════════════════════════════════════════════════════════════════════════

describe("Decisão 10: fechamento (active bank query)", () => {
  it("pago → entra; processando com confirmaEm ≤ envio+2 → entra; aberto → fora", () => {
    const r = fechamento(
      [
        { id: 1201, banco: "pago" },
        { id: 1205, banco: "pago" },
        { id: 1207, banco: "processando", confirmaEm: h("13:31") },
        { id: 1210, banco: "aberto" },
      ],
      envio,
    );
    expect(r).toEqual({
      entra: [1201, 1205, 1207],
      fora: [1210],
      fechouAs: h("13:32"),
    });
  });

  it("all paid → fechouAs = envio (no processing wait)", () => {
    const r = fechamento(
      [{ id: 1, banco: "pago" }, { id: 2, banco: "pago" }],
      envio,
    );
    expect(r.fechouAs).toBe(envio);
    expect(r.entra).toEqual([1, 2]);
    expect(r.fora).toEqual([]);
  });

  it("processando but confirmaEm > envio+2 → fora", () => {
    const r = fechamento(
      [{ id: 1, banco: "processando", confirmaEm: h("13:33") }],
      envio,
    );
    expect(r.fora).toEqual([1]);
    expect(r.entra).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Decisão 11: prazoPagamento (payment deadline)
// ═══════════════════════════════════════════════════════════════════════════

describe("Decisão 11: prazoPagamento (payment deadline)", () => {
  it("confirmado 09:00 → prazo 09:40", () => {
    expect(prazoPagamento(h("09:00"), envio)).toBe(h("09:40"));
  });

  it("confirmado 13:10 → prazo 13:30 (envio caps it)", () => {
    expect(prazoPagamento(h("13:10"), envio)).toBe(envio);
  });

  it("Pix aberto até 09:43 no fim do prazo → espera a chance", () => {
    expect(prazoPagamento(h("09:00"), envio, h("09:43"))).toBe(h("09:43"));
  });

  it("Pix aberto past envio → capped to envio", () => {
    expect(prazoPagamento(h("09:00"), envio, h("14:00"))).toBe(envio);
  });

  it("pagamentoAbertoAte before prazo → prazo prevails", () => {
    expect(prazoPagamento(h("09:00"), envio, h("09:30"))).toBe(h("09:40"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// entregaParte
// ═══════════════════════════════════════════════════════════════════════════

describe("entregaParte (partial delivery)", () => {
  it("sem rota antes → tudo junto", () => {
    expect(entregaParte(5, [])).toEqual({ estoque: 5, resto: 5 });
  });

  it("com rota antes → antecipa o estoque", () => {
    expect(entregaParte(5, [3, 7])).toEqual({ estoque: 3, resto: 5 });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Payment attempt/chance rules (regras2.mjs TRAVA)
// ═══════════════════════════════════════════════════════════════════════════

describe("Payment attempt config (TRAVA)", () => {
  it("Pix total = 10 min (4+2+4)", () => {
    expect(travaTotal("pix")).toBe(10);
  });

  it("Cartão total = 12 min (5+2+5)", () => {
    expect(travaTotal("cartao")).toBe(12);
  });

  it("Pix attempt 1 expires at gerou+4, capped by envio", () => {
    expect(attemptExpiration("pix", 1, h("09:00"), envio)).toBe(h("09:04"));
    expect(attemptExpiration("pix", 1, h("13:28"), envio)).toBe(envio);
  });

  it("Pix attempt 2 expires at gerou+4, capped by envio", () => {
    expect(attemptExpiration("pix", 2, h("09:10"), envio)).toBe(h("09:14"));
    expect(attemptExpiration("pix", 2, h("13:28"), envio)).toBe(envio);
  });

  it("Card attempt 1 = 5 min", () => {
    expect(attemptExpiration("cartao", 1, h("09:00"), envio)).toBe(h("09:05"));
  });

  it("Card attempt 2 = 5 min", () => {
    expect(attemptExpiration("cartao", 2, h("09:10"), envio)).toBe(h("09:15"));
  });

  it("retry earliest start = end + interval", () => {
    expect(retryEarliestStart("pix", h("09:04"))).toBe(h("09:06"));
    expect(retryEarliestStart("cartao", h("09:05"))).toBe(h("09:07"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// canStartAttempt guard
// ═══════════════════════════════════════════════════════════════════════════

describe("canStartAttempt", () => {
  const deadline = h("09:40");

  it("attempt 1 within deadline → true", () => {
    expect(canStartAttempt("pix", 1, h("09:00"), deadline, envio)).toBe(true);
  });

  it("attempt 2 within deadline → true", () => {
    expect(canStartAttempt("pix", 2, h("09:10"), deadline, envio)).toBe(true);
  });

  it("attempt 3 → always false (max 2)", () => {
    expect(canStartAttempt("pix", 3, h("09:15"), deadline, envio)).toBe(false);
  });

  it("attempt 1 past deadline → false", () => {
    expect(canStartAttempt("pix", 1, h("09:41"), deadline, envio)).toBe(false);
  });

  it("attempt 2 past envio → false", () => {
    expect(canStartAttempt("pix", 2, h("13:31"), deadline, envio)).toBe(false);
  });

  it("attempt 2 started before deadline but deadline passed → allowed", () => {
    // Attempt 2 is allowed if it started before envio (not before deadline)
    expect(canStartAttempt("cartao", 2, h("09:41"), deadline, envio)).toBe(true);
  });
});
