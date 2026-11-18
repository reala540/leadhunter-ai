import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { z } from "zod";
import { adminId, supabaseKey, supabaseUrl } from "./env";

export function configured() {
  return z.url({ protocol: /^https?$/ }).safeParse(supabaseUrl()).success &&
    Boolean(supabaseKey().startsWith("sb_publishable_")) &&
    z.uuid().safeParse(adminId()).success;
}

export async function supabase(writable = false) {
  if (!configured()) throw new Error("Supabase configuration is incomplete.");
  const jar = await cookies();
  return createServerClient(supabaseUrl(), supabaseKey(), {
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
  if (!user || user.id !== adminId()) redirect("/login");
  return db;
}
