import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { uuid } from "@forge/contracts";

export async function requireScopedResource(slug: string, path: string, ids: string[] = []) {
  if (ids.some((id) => !uuid.safeParse(id).success)) notFound();
  const cookie = (await headers()).get("cookie") ?? "";
  try {
    const response = await fetch(
      `${process.env.FORGE_API_URL ?? "http://127.0.0.1:3000"}/api/organizations/${encodeURIComponent(slug)}${path}`,
      { headers: { cookie }, cache: "no-store" },
    );
    if (response.status === 401) redirect("/");
    if (response.status === 404) notFound();
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
  }
}
