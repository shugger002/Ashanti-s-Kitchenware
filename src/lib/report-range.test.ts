import assert from "node:assert/strict";
import test from "node:test";
import { reportWindow, shiftDays } from "./report-range";

const now = new Date("2026-11-29T15:00:00Z");

test("today, yesterday, the last 7 days and this month use Accra dates", () => {
  assert.deepEqual(reportWindow("today", now), { range: "today", from: "2026-11-29", to: "2026-11-29", label: "Today" });
  assert.equal(reportWindow("yesterday", now).from, "2026-11-28");
  assert.deepEqual(
    { from: reportWindow("7d", now).from, to: reportWindow("7d", now).to },
    { from: "2026-11-23", to: "2026-11-29" },
  );
  assert.equal(reportWindow("month", now).from, "2026-11-01");
});

test("a custom range is kept, and a backwards or huge one falls back to today", () => {
  assert.equal(reportWindow("custom", now, { from: "2026-11-01", to: "2026-11-15" }).label, "2026-11-01 to 2026-11-15");
  assert.equal(reportWindow("custom", now, { from: "2026-12-01", to: "2026-11-01" }).range, "today");
  assert.equal(reportWindow("custom", now, { from: "2020-01-01", to: "2026-11-29" }).range, "today");
  assert.equal(shiftDays("2026-03-01", -1), "2026-02-28");
});
