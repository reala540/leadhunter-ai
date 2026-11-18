// Configuration values pasted into a dashboard often carry stray spaces or line breaks; ignore them.
export const supabaseUrl = () => (process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim().replace(/\/+$/, "");
export const supabaseKey = () => (process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "").trim();
export const adminId = () => (process.env.LEADHUNTER_ADMIN_ID ?? "").trim().replace(/^["']|["']$/g, "").toLowerCase();
