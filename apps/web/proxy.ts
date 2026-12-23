import { NextResponse, type NextRequest } from "next/server";

export async function proxy(request: NextRequest) {
  const cookie = request.headers.get("cookie");
  let authenticated = false;
  if (cookie) {
    try {
      const response = await fetch(
        `${process.env.FORGE_API_URL ?? "http://127.0.0.1:3000"}/api/auth/get-session`,
        { headers: { cookie }, cache: "no-store" },
      );
      authenticated = response.ok && (await response.json()) !== null;
    } catch {
      authenticated = false;
    }
  }
  if (authenticated) return NextResponse.next();
  return NextResponse.redirect(new URL("/", request.url), 302);
}

export const config = { matcher: ["/:slug/projects/:path*"] };
