import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { uuid } from "@forge/contracts";
import { apiUrl } from "./api-url";

export async function requireScopedResource(slug: string, path: string, ids: string[] = []) {
  if (ids.some((id) => !uuid.safeParse(id).success)) notFound();
  const cookie = (await headers()).get("cookie") ?? "";
  const [pathname, query] = path.split("?", 2);
  try {
    const response = await fetch(
      apiUrl(`/api/organizations/${encodeURIComponent(slug)}${pathname}`, query),
      { headers: { cookie }, cache: "no-store" },
    );
    if (response.status === 401) redirect("/");
    if (response.status === 404) notFound();
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
  }
}
