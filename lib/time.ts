// Every date and time in the app is shown in US Eastern time (New York: the time most of your US prospects keep
// business hours in) with Kenyan time underneath, so you always know when something happened for them and for you.
export const US_TZ = "America/New_York";
export const KENYA_TZ = "Africa/Nairobi";

const formats = new Map<string, Intl.DateTimeFormat>();
function format(tz: string, withYear: boolean) {
  const key = tz + withYear;
  let formatter = formats.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric",
      ...(withYear ? { year: "numeric" } : {}), hour: "numeric", minute: "2-digit", timeZoneName: "short" });
    formats.set(key, formatter);
  }
  return formatter;
}

// "Fri, Nov 21, 2026, 3:35 PM EST" and "Fri, Nov 21, 11:35 PM GMT+3" → labelled for display.
export function dualTime(value: string | Date) {
  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return null;
  const kenya = format(KENYA_TZ, false).format(instant).replace(/GMT\+3|EAT/, "EAT");
  return { iso: instant.toISOString(), us: format(US_TZ, true).format(instant), kenya: "Kenya: " + kenya };
}

// One line, for places that need plain text (CSV exports, messages): "Fri, Nov 21, 2026, 3:35 PM EST (Kenya: Fri, Nov 21, 11:35 PM EAT)".
export function dualTimeText(value: string | Date | null) {
  const time = value ? dualTime(value) : null;
  return time ? `${time.us} (${time.kenya})` : "—";
}
