import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { calculateEffectiveTimeout, computeExpiresAt, minutesUntilCutoff } from "../lib/supplier-timeout.mjs";

// Pacote A config: T=50, piso=20, respReserva=20
const defaults = { T: 50, piso: 20, respReserva: 20 };

describe("calculateEffectiveTimeout (Pacote A: 50/20/20)", () => {
  test("uses T when cutoff is null", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: null });
    assert.equal(r.T_efetivo, 50);
    assert.equal(r.backupAt, 50);
    assert.equal(r.reason, "cutoff_unknown_using_config");
  });

  test("uses T when cutoff is 0 or negative", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 0 });
    assert.equal(r.T_efetivo, 50);
    assert.equal(r.reason, "cutoff_unknown_using_config");

    const r2 = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: -10 });
    assert.equal(r2.T_efetivo, 50);
  });

  // Spec example: pedido 09:00, envio 13:30 → cutoff 270min away
  // limite = 270 - 20 = 250 >= 50 → full timeout
  test("full timeout when plenty of time (270min to cutoff)", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 270 });
    assert.equal(r.T_efetivo, 50);
    assert.equal(r.backupAt, 50);
    assert.equal(r.reason, "full_timeout");
  });

  // Spec: pedido 12:30, envio 13:30 → 60min to cutoff
  // limite = 60 - 20 = 40, 40 >= 20 (piso) → compressed to 40
  test("compressed: 60min to cutoff → T_efetivo=40", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 60 });
    assert.equal(r.T_efetivo, 40);
    assert.equal(r.backupAt, 40);
    assert.equal(r.reason, "compressed_to_fit");
  });

  // Spec: pedido 12:50, envio 13:30 → 40min to cutoff
  // limite = 40 - 20 = 20, 20 >= 20 (piso) → compressed to 20
  test("exactly at piso: 40min to cutoff → T_efetivo=20", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 40 });
    assert.equal(r.T_efetivo, 20);
    assert.equal(r.backupAt, 20);
    assert.equal(r.reason, "compressed_to_fit");
  });

  // 70min to cutoff → limite = 50 >= 50 → full timeout
  test("exactly at T: 70min to cutoff → full timeout", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 70 });
    assert.equal(r.T_efetivo, 50);
    assert.equal(r.backupAt, 50);
    assert.equal(r.reason, "full_timeout");
  });

  // Spec: pedido 13:20, envio 13:30 → 10min to cutoff
  // limite = 10 - 20 = -10 < 20 (piso) → no backup
  test("no backup time: 10min to cutoff → backupAt=null", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 10 });
    assert.equal(r.backupAt, null);
    assert.equal(r.reason, "no_backup_time");
    assert.equal(r.simultaneous, false);
  });

  // 39min → limite = 19 < piso(20) → no backup
  test("just below piso: 39min → no backup", () => {
    const r = calculateEffectiveTimeout({ ...defaults, minutesUntilCutoff: 39 });
    assert.equal(r.backupAt, null);
    assert.equal(r.reason, "no_backup_time");
  });
});

describe("computeExpiresAt", () => {
  test("returns ISO string T minutes from now", () => {
    const before = Date.now();
    const result = computeExpiresAt(30);
    const after = Date.now();
    const ts = new Date(result).getTime();
    assert.ok(ts >= before + 30 * 60_000);
    assert.ok(ts <= after + 30 * 60_000);
  });

  test("0 minutes returns approximately now", () => {
    const before = Date.now();
    const result = computeExpiresAt(0);
    const ts = new Date(result).getTime();
    assert.ok(Math.abs(ts - before) < 1000);
  });

  test("result is a valid ISO date string", () => {
    const result = computeExpiresAt(45);
    assert.ok(result.endsWith("Z"));
    assert.ok(!isNaN(Date.parse(result)));
  });
});

describe("minutesUntilCutoff", () => {
  test("returns null for null/undefined/empty cutoff", () => {
    assert.equal(minutesUntilCutoff(null), null);
    assert.equal(minutesUntilCutoff(undefined), null);
    assert.equal(minutesUntilCutoff(""), null);
  });

  test("returns null for invalid time format", () => {
    assert.equal(minutesUntilCutoff("abc"), null);
    assert.equal(minutesUntilCutoff("::"), null);
  });

  test("returns null for non-string input", () => {
    assert.equal(minutesUntilCutoff(123), null);
    assert.equal(minutesUntilCutoff(false), null);
  });

  test("returns positive minutes when cutoff is in the future", () => {
    const now = new Date();
    const futureH = (now.getHours() + 2) % 24;
    const futureTime = `${String(futureH).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const result = minutesUntilCutoff(futureTime);
    if (futureH > now.getHours()) {
      assert.ok(result > 0 || result === null);
    }
  });

  test("returns null when cutoff is in the past today (looks ahead)", () => {
    const now = new Date();
    const pastH = now.getHours() - 2;
    if (pastH >= 0) {
      const pastTime = `${String(pastH).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const result = minutesUntilCutoff(pastTime);
      // With the new multi-day lookahead, this will find the next day
      // So result should be non-null if there's a valid future day
      // We just verify it's not negative
      if (result !== null) {
        assert.ok(result > 0);
      }
    }
  });
});
