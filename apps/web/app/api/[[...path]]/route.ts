import type { NextRequest } from "next/server";
import { apiUrl } from "../../../lib/api-url";

function endToEndHeaders(source: Headers) {
	const headers = new Headers(source);
	const connection = headers.get("connection")?.split(",") ?? [];
	for (const name of connection) {
		if (name.trim()) headers.delete(name.trim());
	}
	for (const name of [
		"connection",
		"keep-alive",
		"proxy-authenticate",
		"proxy-authorization",
		"proxy-connection",
		"te",
		"trailer",
		"transfer-encoding",
		"upgrade",
	])
		headers.delete(name);
	return headers;
}

async function forward(request: NextRequest) {
	try {
		const headers = endToEndHeaders(request.headers);
		headers.delete("host");
		headers.set("accept-encoding", "identity");
		const upstream = await fetch(
			apiUrl(request.nextUrl.pathname, request.nextUrl.search),
			{
				method: request.method,
				headers,
				body: request.body,
				duplex: "half",
				redirect: "manual",
				cache: "no-store",
				signal: request.signal,
			} as RequestInit,
		);
		const responseHeaders = endToEndHeaders(upstream.headers);
		if (responseHeaders.has("content-encoding")) {
			// Fetch decodes the upstream body.
			responseHeaders.delete("content-encoding");
			responseHeaders.delete("content-length");
		}
		return new Response(upstream.body, {
			status: upstream.status,
			headers: responseHeaders,
		});
	} catch {
		return Response.json(
			{ code: "UPSTREAM_UNAVAILABLE" },
			{
				status: 502,
				headers: { "Cache-Control": "no-store" },
			},
		);
	}
}

export {
	forward as GET,
	forward as HEAD,
	forward as POST,
	forward as PUT,
	forward as PATCH,
	forward as DELETE,
	forward as OPTIONS,
};
