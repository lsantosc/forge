export function apiUrl(path: string, search = "") {
	const upstream = new URL(
		process.env.FORGE_API_URL ?? "http://127.0.0.1:3000",
	);
	if (
		!["http:", "https:"].includes(upstream.protocol) ||
		upstream.username ||
		upstream.password ||
		upstream.search ||
		upstream.hash
	)
		throw new Error("Invalid API URL");

	upstream.pathname = upstream.pathname.replace(/\/$/, "") + path;
	upstream.search = search;
	return upstream;
}
