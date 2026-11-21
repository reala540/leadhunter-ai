import { dualTime } from "../../lib/time";

// A date and time: US Eastern first, Kenyan time on the line below.
export function When({ value }: { value: string | null | undefined }) {
  const time = value ? dualTime(value) : null;
  if (!time) return <>—</>;
  return <time dateTime={time.iso} title={time.us + " · " + time.kenya} className="inline-block align-top leading-tight">
    <span className="block">{time.us}</span><span className="block text-xs opacity-75">{time.kenya}</span>
  </time>;
}
