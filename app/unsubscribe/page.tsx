export const metadata = { title: "Unsubscribe" };

export default async function Unsubscribe({ searchParams }: { searchParams: Promise<{ token?: string; status?: string }> }) {
  const { token, status } = await searchParams;
  const messages: Record<string, string> = {
    done: "You have been unsubscribed. You will not receive further emails from this sender.",
    invalid: "This unsubscribe link is invalid or has expired. Reply to the email with “unsubscribe” and you will be removed.",
    error: "Something went wrong. Please try again, or reply to the email with “unsubscribe”.",
  };
  return <main className="auth-main"><div className="panel space-y-4">
    <h1>Unsubscribe</h1>
    {status ? <p role="status">{messages[status] ?? messages.invalid}</p> :
      <form method="post" action="/api/unsubscribe" className="space-y-4">
        <p>Confirm that you no longer want to receive emails from this sender.</p>
        <input type="hidden" name="token" value={String(token ?? "").slice(0, 64)} />
        <button>Unsubscribe</button>
      </form>}
  </div></main>;
}
