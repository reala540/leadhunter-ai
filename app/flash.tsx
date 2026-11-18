export function Flash({ error, notice }: { error?: string; notice?: string }) {
  return <>
    {error && <p role="alert" className="notice">{String(error).slice(0, 400)}</p>}
    {notice && <p role="status" className="success">{String(notice).slice(0, 400)}</p>}
  </>;
}
