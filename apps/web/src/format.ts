/**
 * Human-facing formatting shared by the dashboard and the reports pages.
 *
 * Both grew their own copy of the same date helper, which is how two lists in
 * one app end up disagreeing about what a date looks like.
 */
import { currentLang, type Lang } from "./i18n";

/**
 * Month names, written out rather than asked of `Intl`.
 *
 * `toLocaleString` follows the *browser's* locale, so the same report read
 * "Sep 9, 2026, 9:33 PM" on one laptop and "09/09/2026 21.33" on the next — and
 * neither is the order this classroom reads dates in. The app already knows
 * which language it is in; the date follows that, not the machine.
 */
const MONTHS: Record<Lang, readonly string[]> = {
  en: [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ],
  id: [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "Mei",
    "Jun",
    "Jul",
    "Agu",
    "Sep",
    "Okt",
    "Nov",
    "Des",
  ],
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** No date and an unreadable date are the same thing to a reader: nothing. */
function parse(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "09 Sep" — day and month, for when the year is obvious from context. */
export function formatDayMonth(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return "—";
  return `${pad2(d.getDate())} ${MONTHS[currentLang()][d.getMonth()]}`;
}

/** "09 Sep 2026" — the date alone, no clock. */
export function formatDate(iso: string | null | undefined): string {
  const d = parse(iso);
  if (!d) return "—";
  return `${formatDayMonth(iso)} ${d.getFullYear()}`;
}

/**
 * "09 Sep 2026, 21:33" — a date a teacher reads, not a machine timestamp.
 *
 * Seconds are noise on a list of past lessons, and the clock is 24-hour: a
 * school timetable is written that way, and it removes the AM/PM a glance can
 * misread on a projector.
 */
export function formatWhen(iso: string): string {
  const d = parse(iso);
  if (!d) return "—";
  return `${formatDate(iso)}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "502 239" — the same grouping the host screen puts on the wall. */
export function formatPin(pin: string): string {
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin;
}
