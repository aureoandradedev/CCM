import { describe, it, expect } from "vitest";
import {
  secondsUntil,
  formatCountdown,
  formatCountdownLong,
  deadlineUrgency,
  deadlineUrgencyTone,
  attemptMethodLabel,
  attemptChanceLabel,
  attemptsRemainingLabel,
  deadlineBannerText,
  activeAttemptText,
  isReorderEligible,
  reorderBannerText,
} from "../payment-cycle-display";
import {
  reorderSubtotal,
  reorderOriginalSubtotal,
  reorderTotalDiff,
  priceDiffDirection,
  priceDiffLabel,
  unavailableLabel,
} from "../reorder";
import type { PaymentAttemptState } from "../payment-cycle-display";
import type { ReorderItem, PriceChange } from "../reorder";

describe("Countdown formatting", () => {
  it("formats 0 seconds as 00:00", () => {
    expect(formatCountdown(0)).toBe("00:00");
  });

  it("formats 65 seconds as 01:05", () => {
    expect(formatCountdown(65)).toBe("01:05");
  });

  it("formats 600 seconds as 10:00", () => {
    expect(formatCountdown(600)).toBe("10:00");
  });

  it("formatCountdownLong shows 'Expirado' for 0", () => {
    expect(formatCountdownLong(0)).toBe("Expirado");
  });

  it("formatCountdownLong shows minutes only when no seconds", () => {
    expect(formatCountdownLong(120)).toBe("2min");
  });

  it("formatCountdownLong shows seconds only when < 1 min", () => {
    expect(formatCountdownLong(45)).toBe("45s");
  });

  it("formatCountdownLong shows both when mixed", () => {
    expect(formatCountdownLong(125)).toBe("2min 5s");
  });
});

describe("secondsUntil", () => {
  it("returns 0 for null date", () => {
    expect(secondsUntil(null)).toBe(0);
  });

  it("returns 0 for past date", () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(secondsUntil(past)).toBe(0);
  });

  it("returns positive for future date", () => {
    const future = new Date(Date.now() + 120_000).toISOString();
    const secs = secondsUntil(future);
    expect(secs).toBeGreaterThan(100);
    expect(secs).toBeLessThanOrEqual(120);
  });
});

describe("Deadline urgency", () => {
  it("critical at 0 seconds", () => {
    expect(deadlineUrgency(0)).toBe("critical");
  });

  it("critical at 60 seconds", () => {
    expect(deadlineUrgency(60)).toBe("critical");
  });

  it("warning at 180 seconds", () => {
    expect(deadlineUrgency(180)).toBe("warning");
  });

  it("normal at 600 seconds", () => {
    expect(deadlineUrgency(600)).toBe("normal");
  });

  it("urgency tone: critical is red", () => {
    expect(deadlineUrgencyTone("critical")).toBe("text-brand-red");
  });

  it("urgency tone: warning is orange", () => {
    expect(deadlineUrgencyTone("warning")).toBe("text-brand-orange");
  });

  it("urgency tone: normal is green", () => {
    expect(deadlineUrgencyTone("normal")).toBe("text-brand-green");
  });
});

describe("Attempt labels", () => {
  it("pix method label", () => {
    expect(attemptMethodLabel("pix")).toBe("Pix");
  });

  it("card method label", () => {
    expect(attemptMethodLabel("cartao-credito")).toBe("Cartão");
  });

  it("chance label for attempt 1", () => {
    expect(attemptChanceLabel(1)).toBe("1ª chance");
  });

  it("chance label for attempt 2", () => {
    expect(attemptChanceLabel(2)).toBe("2ª chance");
  });

  it("attempts remaining: 0 used", () => {
    expect(attemptsRemainingLabel(0)).toBe("2 tentativas restantes");
  });

  it("attempts remaining: 1 used", () => {
    expect(attemptsRemainingLabel(1)).toBe("1 tentativa restante");
  });

  it("attempts remaining: 2 used", () => {
    expect(attemptsRemainingLabel(2)).toBe("Nenhuma tentativa restante");
  });
});

describe("deadlineBannerText", () => {
  const base: PaymentAttemptState = {
    v2: true,
    payment_deadline_at: new Date(Date.now() + 1_200_000).toISOString(),
    shipping_cutoff_at: new Date(Date.now() + 3_600_000).toISOString(),
    payment_status: "pendente",
    pix_attempts: 0,
    card_attempts: 0,
    active_attempt: null,
    config: {},
  };

  it("returns null when v2 is false", () => {
    expect(deadlineBannerText({ ...base, v2: false })).toBeNull();
  });

  it("returns null when payment is pago", () => {
    expect(deadlineBannerText({ ...base, payment_status: "pago" })).toBeNull();
  });

  it("returns authorized text when autorizado", () => {
    const result = deadlineBannerText({ ...base, payment_status: "autorizado" });
    expect(result?.title).toBe("Pagamento autorizado");
    expect(result?.showClock).toBe(false);
  });

  it("returns clock banner when pending with time", () => {
    const result = deadlineBannerText(base);
    expect(result?.showClock).toBe(true);
    expect(result?.title).toBe("Pedido confirmado");
  });

  it("returns expired text when past deadline", () => {
    const expired = {
      ...base,
      payment_deadline_at: new Date(Date.now() - 60_000).toISOString(),
      shipping_cutoff_at: new Date(Date.now() - 60_000).toISOString(),
    };
    const result = deadlineBannerText(expired);
    expect(result?.title).toBe("O prazo para pagamento terminou");
    expect(result?.showClock).toBe(false);
  });
});

describe("activeAttemptText", () => {
  it("returns null when no active attempt", () => {
    expect(activeAttemptText(null)).toBeNull();
  });

  it("returns label and countdown for active pix attempt", () => {
    const attempt = {
      id: "test",
      method: "pix",
      attempt_number: 1,
      phase: "active",
      started_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 180_000).toISOString(),
      status: "active",
      authorized_at: null,
    };
    const result = activeAttemptText(attempt);
    expect(result?.label).toBe("Pix · 1ª chance");
    expect(result?.countdown).toMatch(/^\d{2}:\d{2}$/);
  });

  it("returns null for non-active status", () => {
    const attempt = {
      id: "test",
      method: "pix",
      attempt_number: 1,
      phase: "expired",
      started_at: new Date().toISOString(),
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      status: "expired",
      authorized_at: null,
    };
    expect(activeAttemptText(attempt)).toBeNull();
  });
});

describe("Reorder eligibility", () => {
  it("eligible: cancelled by deadline", () => {
    expect(isReorderEligible("cancelado", [{ type: "payment_deadline_expired" }])).toBe(true);
  });

  it("eligible: cancelled by cutoff", () => {
    expect(isReorderEligible("cancelado", [{ type: "cutoff_no_payment" }])).toBe(true);
  });

  it("eligible: cancelled by reconciliation", () => {
    expect(isReorderEligible("cancelado", [{ type: "reconciliation_not_paid_cancelled" }])).toBe(true);
  });

  it("not eligible: customer cancelled", () => {
    expect(isReorderEligible("cancelado", [{ type: "pedido-cancelado" }])).toBe(false);
  });

  it("not eligible: not cancelled", () => {
    expect(isReorderEligible("em-separacao", [{ type: "payment_deadline_expired" }])).toBe(false);
  });

  it("banner text has correct CTA", () => {
    const text = reorderBannerText();
    expect(text.cta).toBe("Refazer pedido");
  });
});

describe("Reorder price helpers", () => {
  const items: ReorderItem[] = [
    {
      product_id: "p1", name: "A", sku: null, image: null, unit: "un", qty: 2,
      price_tier: "retail", current_unit_price_centavos: 1000, current_retail_price_centavos: 1000,
      current_line_centavos: 2000, original_unit_price_centavos: 800, original_line_centavos: 1600,
      price_changed: true,
    },
    {
      product_id: "p2", name: "B", sku: null, image: null, unit: "un", qty: 3,
      price_tier: "wholesale", current_unit_price_centavos: 500, current_retail_price_centavos: 600,
      current_line_centavos: 1500, original_unit_price_centavos: 500, original_line_centavos: 1500,
      price_changed: false,
    },
  ];

  it("reorderSubtotal sums current line centavos", () => {
    expect(reorderSubtotal(items)).toBe(3500);
  });

  it("reorderOriginalSubtotal sums original line centavos", () => {
    expect(reorderOriginalSubtotal(items)).toBe(3100);
  });

  it("reorderTotalDiff returns current - original", () => {
    expect(reorderTotalDiff(items)).toBe(400);
  });
});

describe("Price diff helpers", () => {
  it("priceDiffDirection: up", () => {
    const change: PriceChange = { product_id: "p1", name: "A", qty: 1, original_unit_centavos: 100, current_unit_centavos: 150, diff_centavos: 50, original_line_centavos: 100, current_line_centavos: 150 };
    expect(priceDiffDirection(change)).toBe("up");
  });

  it("priceDiffDirection: down", () => {
    const change: PriceChange = { product_id: "p1", name: "A", qty: 1, original_unit_centavos: 150, current_unit_centavos: 100, diff_centavos: -50, original_line_centavos: 150, current_line_centavos: 100 };
    expect(priceDiffDirection(change)).toBe("down");
  });

  it("priceDiffDirection: same", () => {
    const change: PriceChange = { product_id: "p1", name: "A", qty: 1, original_unit_centavos: 100, current_unit_centavos: 100, diff_centavos: 0, original_line_centavos: 100, current_line_centavos: 100 };
    expect(priceDiffDirection(change)).toBe("same");
  });

  it("priceDiffLabel: increase", () => {
    const change: PriceChange = { product_id: "p1", name: "A", qty: 1, original_unit_centavos: 100, current_unit_centavos: 150, diff_centavos: 50, original_line_centavos: 100, current_line_centavos: 150 };
    expect(priceDiffLabel(change)).toBe("+R$ 0,50");
  });

  it("priceDiffLabel: decrease", () => {
    const change: PriceChange = { product_id: "p1", name: "A", qty: 1, original_unit_centavos: 150, current_unit_centavos: 100, diff_centavos: -50, original_line_centavos: 150, current_line_centavos: 100 };
    expect(priceDiffLabel(change)).toBe("-R$ 0,50");
  });

  it("unavailableLabel: esgotado", () => {
    expect(unavailableLabel("esgotado")).toBe("Produto esgotado");
  });

  it("unavailableLabel: indisponivel", () => {
    expect(unavailableLabel("indisponivel")).toBe("Produto indisponível");
  });
});
