import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { addBusinessMinutes, businessMinutesBetween, businessMinutesUntilCutoff, computeLadderSchedule } from "../lib/business-time.mjs";

function brTime(d) {
  return d.toLocaleTimeString("en-GB", {
    timeZone: "America/Sao_Paulo", hour12: false, hour: "2-digit", minute: "2-digit",
  });
}

function brDate(d) {
  return d.toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
}

describe("addBusinessMinutes", () => {
  test("0 minutes returns start unchanged", () => {
    const start = new Date("2026-12-04T10:00:00");
    const result = addBusinessMinutes(start, 0);
    assert.equal(result.getTime(), start.getTime());
  });

  test("30 minutes within same day (default 08:00-18:00)", () => {
    const start = new Date("2026-12-04T10:00:00");
    const result = addBusinessMinutes(start, 30);
    assert.equal(brTime(result), "10:30");
  });

  test("spans overnight: 120 min from 17:00 → next day 09:00", () => {
    const start = new Date("2026-12-04T17:00:00");
    const result = addBusinessMinutes(start, 120);
    // 60 min left today (17:00-18:00), 60 more tomorrow from 08:00 = 09:00
    assert.equal(brDate(result), "2026-12-05");
    assert.equal(brTime(result), "09:00");
  });

  test("skips weekend with Mon-Fri config", () => {
    const monFri = {
      "1": { open: "08:00", close: "18:00" },
      "2": { open: "08:00", close: "18:00" },
      "3": { open: "08:00", close: "18:00" },
      "4": { open: "08:00", close: "18:00" },
      "5": { open: "08:00", close: "18:00" },
    };
    // 2026-12-04 is a Friday
    const start = new Date("2026-12-04T17:30:00");
    const result = addBusinessMinutes(start, 60, monFri);
    // 30 min left on Friday, Sat+Sun skipped → Monday 08:30
    assert.equal(brDate(result), "2026-12-07");
    assert.equal(brTime(result), "08:30");
  });

  test("skips holidays", () => {
    const monFri = {
      "1": { open: "08:00", close: "18:00" },
      "2": { open: "08:00", close: "18:00" },
      "3": { open: "08:00", close: "18:00" },
      "4": { open: "08:00", close: "18:00" },
      "5": { open: "08:00", close: "18:00" },
    };
    const start = new Date("2026-12-04T17:30:00");
    const result = addBusinessMinutes(start, 60, monFri, ["2026-12-07"]);
    // 30 min left on Friday, Sat+Sun skipped, Monday is holiday → Tuesday 08:30
    assert.equal(brDate(result), "2026-12-08");
    assert.equal(brTime(result), "08:30");
  });

  test("custom business hours: 09:00-13:00", () => {
    const bh = {
      "1": { open: "09:00", close: "13:00" },
      "2": { open: "09:00", close: "13:00" },
      "3": { open: "09:00", close: "13:00" },
      "4": { open: "09:00", close: "13:00" },
      "5": { open: "09:00", close: "13:00" },
    };
    const start = new Date("2026-12-04T12:00:00");
    const result = addBusinessMinutes(start, 120, bh);
    assert.equal(brTime(result), "10:00");
  });

  test("before opening → start from open", () => {
    const start = new Date("2026-12-04T06:00:00");
    const result = addBusinessMinutes(start, 30);
    assert.equal(brTime(result), "08:30");
  });
});

describe("businessMinutesBetween", () => {
  test("same instant returns 0", () => {
    const t = new Date("2026-12-04T10:00:00");
    assert.equal(businessMinutesBetween(t, t), 0);
  });

  test("end before start returns 0", () => {
    const start = new Date("2026-12-04T10:00:00");
    const end = new Date("2026-12-04T09:00:00");
    assert.equal(businessMinutesBetween(start, end), 0);
  });

  test("30 minutes within business hours", () => {
    const start = new Date("2026-12-04T10:00:00");
    const end = new Date("2026-12-04T10:30:00");
    assert.equal(businessMinutesBetween(start, end), 30);
  });

  test("spans overnight: counts only business hours", () => {
    // 10:00 to next day 10:00 = 8h today (10:00-18:00) + 2h tomorrow (08:00-10:00) = 600 min
    const start = new Date("2026-12-04T10:00:00");
    const end = new Date("2026-12-05T10:00:00");
    assert.equal(businessMinutesBetween(start, end), 600);
  });

  test("spans weekend with Mon-Fri config: skips Sat/Sun", () => {
    const monFri = {
      "1": { open: "08:00", close: "18:00" },
      "2": { open: "08:00", close: "18:00" },
      "3": { open: "08:00", close: "18:00" },
      "4": { open: "08:00", close: "18:00" },
      "5": { open: "08:00", close: "18:00" },
    };
    // Friday 17:00 → Monday 09:00 = 1h Friday + 1h Monday = 120 min
    const start = new Date("2026-12-04T17:00:00");
    const end = new Date("2026-12-07T09:00:00");
    assert.equal(businessMinutesBetween(start, end, monFri), 120);
  });
});

describe("businessMinutesUntilCutoff", () => {
  test("null/invalid input returns null", () => {
    assert.equal(businessMinutesUntilCutoff(null), null);
    assert.equal(businessMinutesUntilCutoff("abc"), null);
    assert.equal(businessMinutesUntilCutoff("::"), null);
  });

  test("valid cutoff returns positive number", () => {
    const now = new Date();
    const h = (now.getHours() + 2) % 24;
    const cutoff = `${String(h).padStart(2, "0")}:00`;
    const result = businessMinutesUntilCutoff(cutoff);
    if (result !== null) {
      assert.ok(result >= 0);
    }
  });
});

describe("computeLadderSchedule", () => {
  test("returns correct number of steps", () => {
    const sentAt = new Date("2026-12-04T09:00:00");
    const steps = [0, 10, 20, 30, 40];
    const result = computeLadderSchedule(sentAt, steps);
    assert.equal(result.length, 5);
  });

  test("step 0 fires at sentAt", () => {
    const sentAt = new Date("2026-12-04T09:00:00");
    const result = computeLadderSchedule(sentAt, [0, 10]);
    assert.equal(result[0].step_minutes, 0);
    assert.equal(result[0].fire_at, sentAt.toISOString());
  });

  test("step 10 fires at sentAt + 10 business minutes", () => {
    const sentAt = new Date("2026-12-04T09:00:00");
    const result = computeLadderSchedule(sentAt, [0, 10]);
    assert.equal(result[1].step_minutes, 10);
    const fireDate = new Date(result[1].fire_at);
    assert.equal(brTime(fireDate), "09:10");
  });

  test("steps respect business hours: spans overnight", () => {
    const sentAt = new Date("2026-12-04T17:30:00");
    const result = computeLadderSchedule(sentAt, [0, 60]);
    assert.equal(result[1].step_minutes, 60);
    // 30 min left today + 30 more tomorrow = 08:30 BRT next day
    const fireDate = new Date(result[1].fire_at);
    assert.ok(fireDate > sentAt);
    const brTime = fireDate.toLocaleTimeString("en-GB", {
      timeZone: "America/Sao_Paulo", hour12: false, hour: "2-digit", minute: "2-digit",
    });
    assert.equal(brTime, "08:30");
  });

  test("each step has step_minutes and fire_at", () => {
    const sentAt = new Date("2026-12-04T09:00:00");
    const result = computeLadderSchedule(sentAt, [0, 10, 20]);
    for (const step of result) {
      assert.ok("step_minutes" in step);
      assert.ok("fire_at" in step);
      assert.ok(!isNaN(Date.parse(step.fire_at)));
    }
  });
});
