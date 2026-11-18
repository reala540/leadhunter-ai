import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { z } from "zod";

export function configured() {
  return z.url({ protocol: /^https?$/ }).safeParse(process.env.NEXT_PUBLIC_SUPABASE_URL).success &&
    Boolean(process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.startsWith("sb_publishable_")) &&
    z.uuid().safeParse(process.env.LEADHUNTER_ADMIN_ID).success;
}

export async function supabase(writable = false) {
  if (!configured()) throw new Error("Supabase configuration is incomplete.");
  const jar = await cookies();
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, {
    cookieOptions: { httpOnly: true, sameSite: "lax" },
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (values) => {
        if (writable) values.forEach(({ name, value, options }) => jar.set(name, value, options));
      },
    },
  });
}

export async function requireAdmin(writable = false) {
  await connection();
  if (!configured()) redirect("/login");
  const db = await supabase(writable);
  const { data: { user } } = await db.auth.getUser();
  if (!user || user.id !== process.env.LEADHUNTER_ADMIN_ID) redirect("/login");
  return db;
}
