export const REPORT_RANGES = ["today", "yesterday", "7d", "30d", "month"] as const;
export type ReportRange = (typeof REPORT_RANGES)[number] | "custom";

export type ReportWindow = {
  range: ReportRange;
  from: string;
  to: string;
  label: string;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function accraDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Accra",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function shiftDays(iso: string, days: number) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year!, (month ?? 1) - 1, day ?? 1));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function spanDays(from: string, to: string) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.round((end - start) / 86_400_000);
}

/** Accra calendar window for the books. A bad custom range falls back to today. */
export function reportWindow(
  range: string | undefined,
  now = new Date(),
  custom?: { from?: string; to?: string },
): ReportWindow {
  const today = accraDay(now);
  if (range === "yesterday") {
    const day = shiftDays(today, -1);
    return { range: "yesterday", from: day, to: day, label: "Yesterday" };
  }
  if (range === "7d") return { range: "7d", from: shiftDays(today, -6), to: today, label: "Last 7 days" };
  if (range === "30d") return { range: "30d", from: shiftDays(today, -29), to: today, label: "Last 30 days" };
  if (range === "month") return { range: "month", from: `${today.slice(0, 8)}01`, to: today, label: "This month" };
  if (range === "custom") {
    const from = custom?.from ?? "";
    const to = custom?.to ?? "";
    if (DAY.test(from) && DAY.test(to) && from <= to && spanDays(from, to) <= 366) {
      return { range: "custom", from, to, label: from === to ? from : `${from} to ${to}` };
    }
  }
  return { range: "today", from: today, to: today, label: "Today" };
}
