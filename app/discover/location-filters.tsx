"use client";

import { useState } from "react";
import type { LocationIndex } from "../../lib/locations";

// Country → state/province/region → city pickers. Changing a parent resets incompatible children;
// "Any Country" disables and clears the narrower pickers. The server re-validates every combination.
export function LocationFilters({ index, country: initialCountry, subdivision: initialSubdivision, city: initialCity }:
  { index: LocationIndex; country: string; subdivision: string; city: string }) {
  const [country, setCountry] = useState(initialCountry);
  const [subdivision, setSubdivision] = useState(initialSubdivision);
  const [city, setCity] = useState(initialCity);
  const subdivisions = country ? index.subdivisions[country] ?? [] : [];
  const cities = country ? (index.cities[country] ?? []).filter((entry) => !subdivision || entry.subdivision === subdivision) : [];

  return <>
    <label>Country
      <select name="country" value={country} onChange={(event) => { setCountry(event.target.value); setSubdivision(""); setCity(""); }}>
        <option value="">Any Country</option>
        {index.countries.map((entry) => <option key={entry.code} value={entry.code}>{entry.name} ({entry.places.toLocaleString()})</option>)}
      </select>
    </label>
    <label>State / Province / Region
      <select name="subdivision" value={subdivision} disabled={!country}
        onChange={(event) => {
          const next = event.target.value;
          setSubdivision(next);
          if (next && city && !(index.cities[country] ?? []).some((entry) => entry.id === city && entry.subdivision === next)) setCity("");
        }}>
        <option value="">Any State / Province / Region</option>
        {subdivisions.map((entry) => <option key={entry.code} value={entry.code}>{entry.name} ({entry.places.toLocaleString()})</option>)}
      </select>
    </label>
    <label>City
      <select name="city" value={city} disabled={!country} onChange={(event) => setCity(event.target.value)}>
        <option value="">Any City</option>
        {cities.map((entry) => <option key={entry.id} value={entry.id}>{entry.label} ({entry.places.toLocaleString()})</option>)}
      </select>
    </label>
  </>;
}
