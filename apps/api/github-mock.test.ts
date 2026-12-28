export const link = { id: 42, account: { id: 7 }, suspended_at: null };
export function mockGithub(path: string) {
  if (path.endsWith("/outside/installation")) return new Response(null, { status: 404 });
  if (path.endsWith("/installation") || path.endsWith("/app/installations/42"))
    return Response.json(link);
  const id = path.endsWith("/one") || path.endsWith("/11") ? 11 : 12;
  return Response.json({
    id,
    owner: { id: 7 },
    private: true,
    html_url: "https://github.com/team/" + (id === 11 ? "one" : "two"),
  });
}
if (process.env.FORGE_TEST_DB && process.argv[1]?.endsWith("github-confirm.ts"))
  globalThis.fetch = ((path: string) => mockGithub(path)) as typeof fetch;
