"use client";

import { useState } from "react";
import type { CityOption, LocationIndex } from "../../lib/locations";

// Country → state/province/region → city pickers. Changing a parent resets incompatible children;
// "Any Country" disables and clears the narrower pickers. The server re-validates every combination.
export function LocationFilters({ index, country: initialCountry, subdivision: initialSubdivision, city: initialCity }:
  { index: LocationIndex; country: string; subdivision: string; city: string }) {
  const [country, setCountry] = useState(initialCountry);
  const [subdivision, setSubdivision] = useState(initialSubdivision);
  const [city, setCity] = useState(initialCity);
  // Cities arrive with the page for the chosen state; other states' cities are fetched when picked.
  const [loaded, setLoaded] = useState<Record<string, CityOption[]>>(() => {
    const byState: Record<string, CityOption[]> = {};
    for (const list of Object.values(index.cities)) for (const entry of list) if (entry.subdivision) (byState[entry.subdivision] ??= []).push(entry);
    return byState;
  });
  const [loading, setLoading] = useState(false);
  const subdivisions = country ? index.subdivisions[country] ?? [] : [];
  const cities = subdivision ? loaded[subdivision] ?? [] : [];
  const loadCities = async (state: string) => {
    if (!state || loaded[state]) return;
    setLoading(true);
    try {
      const response = await fetch("/discover/cities?" + new URLSearchParams({ subdivision: state }));
      const json = await response.json() as { cities?: Record<string, CityOption[]> };
      setLoaded((current) => ({ ...current, [state]: Object.values(json.cities ?? {}).flat() }));
    } catch {
      setLoaded((current) => ({ ...current, [state]: [] }));
    }
    setLoading(false);
  };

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
          setCity("");
          void loadCities(next);
        }}>
        <option value="">Any State / Province / Region</option>
        {subdivisions.map((entry) => <option key={entry.code} value={entry.code}>{entry.name} ({entry.places.toLocaleString()})</option>)}
      </select>
    </label>
    <label>City
      <select name="city" value={city} disabled={!subdivision || loading} onChange={(event) => setCity(event.target.value)}>
        <option value="">{!subdivision ? "Choose a state first" : loading ? "Loading cities…" : "Any City"}</option>
        {cities.map((entry) => <option key={entry.id} value={entry.id}>{entry.label} ({entry.places.toLocaleString()})</option>)}
      </select>
    </label>
  </>;
}
