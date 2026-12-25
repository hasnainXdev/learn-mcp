// The report's period, split into calendar months. Pure functions, no database: the
// Workflow reads one month per step, so a crash resumes at the month it was on.

// The Workflow reads one page per month, so the period is capped. 13 months covers a
// full year however it is aligned (a year that starts mid-month touches 13 months).
export const MAX_MONTHS = 13;

export interface MonthPage {
  // "2026-03": part of the step's name, so each page is its own saved step.
  month: string;
  // The days of that month inside the period, both included.
  from: string;
  to: string;
}

const iso = (date: Date) => date.toISOString().slice(0, 10);

// Every month the period touches, oldest first, with the days of it that count.
export function monthPages(from: string, to: string): MonthPage[] {
  const pages: MonthPage[] = [];
  const last = new Date(`${to}T00:00:00Z`);
  let cursor = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
  while (cursor <= last) {
    const next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    const lastDay = new Date(next.getTime() - 86_400_000);
    const start = iso(cursor) < from ? from : iso(cursor);
    const end = iso(lastDay) > to ? to : iso(lastDay);
    pages.push({ month: iso(cursor).slice(0, 7), from: start, to: end });
    cursor = next;
  }
  return pages;
}

// Returns what to fix, or nothing when the period is fine.
export function periodProblem(from: string, to: string, today: string): string | undefined {
  if (from > to) return `from (${from}) is after to (${to}). Swap them.`;
  if (to > today) return `to (${to}) is in the future. Use today (${today}) or an earlier day.`;
  if (monthPages(from, to).length > MAX_MONTHS) return `The period touches more than ${MAX_MONTHS} calendar months. Ask for a year or less, for example 2026-01-01 to 2026-12-31.`;
  return undefined;
}
