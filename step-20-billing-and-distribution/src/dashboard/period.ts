// The periods a dashboard can be about, and the period just before each one (for "up 12% on the
// last quarter"). Everything is in UTC and works on whole days (YYYY-MM-DD), the same format the
// sales tools take. A model names a preset ("last_quarter"); the server turns it into dates, so the
// model never has to do calendar arithmetic (it is bad at it, and the figures must be exact).

export const PERIOD_PRESETS = ["this_month", "last_month", "this_quarter", "last_quarter", "year_to_date", "last_12_months", "all_time"] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

export interface Period {
  from?: string;
  to?: string;
  label: string;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");
const iso = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(day)}`;
const lastDay = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

// A month counted from year 0 (0-based), so "three months earlier" is plain subtraction.
const index = (year: number, month: number) => year * 12 + (month - 1);
const yearOf = (i: number) => Math.floor(i / 12);
const monthOf = (i: number) => (i % 12) + 1;

// Whole months from the first day of month index `a` to the last day of month index `b`.
function monthsPeriod(a: number, b: number, label: string): Period {
  return { from: iso(yearOf(a), monthOf(a), 1), to: iso(yearOf(b), monthOf(b), lastDay(yearOf(b), monthOf(b))), label };
}

const monthName = (i: number) => `${MONTHS[monthOf(i) - 1]} ${yearOf(i)}`;

export function resolvePreset(preset: PeriodPreset, today: Date): Period {
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth() + 1;
  const here = index(year, month);
  const quarterStart = here - ((month - 1) % 3);
  switch (preset) {
    case "this_month":
      return monthsPeriod(here, here, `${monthName(here)} (so far)`);
    case "last_month":
      return monthsPeriod(here - 1, here - 1, monthName(here - 1));
    case "this_quarter":
      return monthsPeriod(quarterStart, quarterStart + 2, `Q${Math.floor((month - 1) / 3) + 1} ${year} (so far)`);
    case "last_quarter": {
      const start = quarterStart - 3;
      return monthsPeriod(start, start + 2, `Q${Math.floor((monthOf(start) - 1) / 3) + 1} ${yearOf(start)}`);
    }
    case "year_to_date":
      return { from: iso(year, 1, 1), to: iso(year, month, today.getUTCDate()), label: `${year} so far` };
    case "last_12_months":
      return monthsPeriod(here - 11, here, `the last 12 months (${monthName(here - 11)} to ${monthName(here)})`);
    case "all_time":
      return { label: "all time" };
  }
}

const dayNumber = (d: string) => Math.floor(Date.parse(`${d}T00:00:00Z`) / 86_400_000);
const fromDayNumber = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);

// A period the person named by dates.
export function customPeriod(from: string, to: string): Period {
  return { from, to, label: `${from} to ${to}` };
}

// The period of the same length that ends the day before this one starts. By months when this period is whole
// months (so the quarter before a quarter is the quarter before), else by days. "All time" has none.
export function previousPeriod(period: Period): Period | undefined {
  if (!period.from || !period.to) return undefined;
  const [fy, fm, fd] = period.from.split("-").map(Number);
  const [ty, tm, td] = period.to.split("-").map(Number);
  const wholeMonths = fd === 1 && td === lastDay(ty, tm);
  if (wholeMonths) {
    const a = index(fy, fm);
    const b = index(ty, tm);
    const length = b - a + 1;
    return monthsPeriod(a - length, b - length, "the period before");
  }
  const length = dayNumber(period.to) - dayNumber(period.from) + 1;
  return { from: fromDayNumber(dayNumber(period.from) - length), to: fromDayNumber(dayNumber(period.from) - 1), label: "the period before" };
}

// The first day of the month `monthsBack` months before today's month, and the last day of last month:
// the window the forecast learns from (complete months only: the current month is still filling up).
export function completeMonthsWindow(today: Date, monthsBack: number): { from: string; to: string } {
  const here = index(today.getUTCFullYear(), today.getUTCMonth() + 1);
  const a = here - monthsBack;
  const b = here - 1;
  return { from: iso(yearOf(a), monthOf(a), 1), to: iso(yearOf(b), monthOf(b), lastDay(yearOf(b), monthOf(b))) };
}

// "2026-11" -> the next `count` months: ["2026-12", "2027-01", ...].
export function nextMonths(last: string, count: number): string[] {
  const [y, m] = last.split("-").map(Number);
  const start = index(y, m);
  return Array.from({ length: count }, (_, i) => `${yearOf(start + i + 1)}-${pad(monthOf(start + i + 1))}`);
}
