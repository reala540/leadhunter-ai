-- Search results from the free search services (Serper, SerpApi, Tavily), kept 30 days so the same search never
-- uses the free allowance twice. Written and read only by the research job (no app access).
create table public.search_cache (
  query text not null check (length(query) between 1 and 500),
  country text not null check (length(country) between 2 and 3),
  provider text not null,
  results jsonb not null,
  created_at timestamptz not null default now(),
  primary key (query, country)
);
alter table public.search_cache enable row level security;
revoke all on public.search_cache from public, anon, authenticated;
