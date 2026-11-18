import { Submit } from "../discover/submit";
import { signIn } from "../actions";
import { configured } from "../../lib/auth";

export default async function Login({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const ready = configured();
  const { error } = await searchParams;
  return <main className="auth-main"><div className="panel space-y-5">
    <h1>LeadHunter AI</h1>
    <p>Sign in to the lead research workspace.</p>
    {!ready ? <p role="status" className="notice">Administrator sign-in is unavailable until Supabase is configured.</p> :
      <form action={signIn} className="grid gap-4">
        {error && <p role="alert" className="notice">Sign-in failed. Check your credentials and try again.</p>}
        <label>Email<input name="email" type="email" autoComplete="username" required maxLength={254} /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required maxLength={1024} /></label>
        <Submit label="Sign in" pendingLabel="Signing in…" />
      </form>}
  </div></main>;
}
