import { afterAll, beforeAll, beforeEach, jest, test } from "bun:test";
import { type Browser, chromium, expect as baseExpect, type Page } from "@playwright/test";
import { spawn, type Subprocess } from "bun";

const projectId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const repositoryId = "00000000-0000-4000-8000-000000000003";
const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
let browser: Browser;
let web: Subprocess;
let api: ReturnType<typeof Bun.serve>;
let webOrigin: string;
let availableRuns: "unavailable" | "missing" | "empty" | "data" = "missing";
let delayAlpha = false;
let longTaskKey = false;
let rejectLogin = false;
const signInRequests: Array<{ email: string; password: string }> = [];
let pendingList: { path: string; response: Promise<void> } | undefined;
const delayedPaths = new Set<string>();
let tasksUnavailable = false;
const calls = new Map<string, number>();
const expect = baseExpect.configure({ timeout: 15_000 });
jest.setTimeout(120_000);

const task = (key = "OPS-1", title: string | null = null) => ({
  id: taskId,
  projectId,
  key,
  title,
  description: null,
});
const project = (slug = "store") => ({ id: projectId, slug });
const runItems = [
  { id: uuid(101), status: "queued" },
  { id: uuid(102), status: "running" },
  { id: uuid(103), status: "awaiting_approval" },
  { id: uuid(104), status: "succeeded" },
  { id: uuid(105), status: "failed" },
  { id: uuid(106), status: "cancelled" },
];
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(body, { status, headers });

function projectItems(slug: string) {
  if (slug === "empty") return [];
  if (slug === "alpha") return [project("Alpha Project")];
  const count = slug === "many" ? 21 : slug === "exact20" ? 20 : slug === "many41" ? 41 : 0;
  if (count === 0) return [project()];
  return Array.from({ length: count }, (_, index) => ({ id: uuid(index + 1), slug: `project-${index + 1}` }));
}

async function handleApi(request: Request) {
  const url = new URL(request.url);
  const key = `${request.method} ${url.pathname}`;
  calls.set(key, (calls.get(key) ?? 0) + 1);
  if (url.pathname === "/api/auth/get-session") {
    return json(request.headers.get("cookie")?.includes("session=valid") ? { user: { id: "member" } } : null);
  }
  if (url.pathname === "/api/auth/sign-in/email" && request.method === "POST") {
    signInRequests.push((await request.clone().json()) as { email: string; password: string });
    if (rejectLogin) return json({ code: "INVALID_CREDENTIALS" }, 401);
    return json({ user: { id: "member" } }, 200, { "Set-Cookie": "session=valid; Path=/; HttpOnly; SameSite=Lax" });
  }
  if (url.pathname === "/api/auth/sign-out" && request.method === "POST") {
    return json({ success: true }, 200, { "Set-Cookie": "session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" });
  }

  const match = url.pathname.match(/^\/api\/organizations\/([^/]+)\/(.*)$/);
  if (!match) return json({ code: "not_found" }, 404);
  const slug = decodeURIComponent(match[1]);
  const path = match[2];
  if (slug === "outsider") return json({ code: "not_found" }, 404);
  if (pendingList?.path === path && url.searchParams.get("limit") === "20") await pendingList.response;
  if (slug === "alpha" && delayAlpha && path === "projects") await new Promise((resolve) => setTimeout(resolve, 300));
  if (path === "projects") {
    const all = projectItems(slug);
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const after = url.searchParams.get("after");
    const start = after ? all.findIndex((item) => item.id === after) + 1 : 0;
    const items = all.slice(start, start + limit);
    return json({ items, nextCursor: start + limit < all.length ? items.at(-1)?.id ?? null : null });
  }
  if (path === `projects/${projectId}`) return json(project());
  if (path === `projects/${projectId}/tasks`) {
    if (delayedPaths.has(path)) await new Promise((resolve) => setTimeout(resolve, 300));
    if (tasksUnavailable) return json({ code: "unavailable" }, 503);
    const taskCount = slug === "many" ? 21 : slug === "exact20" ? 20 : slug === "many41" ? 41 : 0;
    const all = slug === "empty" ? [] : taskCount ? Array.from({ length: taskCount }, (_, index) => ({ ...task(`TASK-${index + 1}`), id: uuid(index + 101) })) : [task(longTaskKey ? "K".repeat(200) : "OPS-1")];
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const after = url.searchParams.get("after");
    const start = after ? all.findIndex((item) => item.id === after) + 1 : 0;
    const items = all.slice(start, start + limit);
    return json({ items, nextCursor: start + limit < all.length ? items.at(-1)?.id ?? null : null });
  }
  if (path === `projects/${projectId}/tasks/${taskId}`) return json(task());
  if (path === `projects/${projectId}/configuration`) return json({ defaultRepositoryId: slug === "configured" ? repositoryId : null });
  if (path === `projects/${projectId}/tasks/${taskId}/runs`) {
    if (delayedPaths.has(path)) await new Promise((resolve) => setTimeout(resolve, 300));
    if (availableRuns === "unavailable") return json({ code: "unavailable" }, 503);
    if (availableRuns === "missing") return json({ code: "not_found" }, 404);
    const items = availableRuns === "data" ? runItems : [];
    const after = url.searchParams.get("after");
    const start = after ? items.findIndex((item) => item.id === after) + 1 : 0;
    const page = items.slice(start, start + 20);
    return json({ items: page, nextCursor: start + 20 < items.length ? page.at(-1)?.id ?? null : null });
  }
  return json({ code: "not_found" }, 404);
}

async function signIn(page: Page, password = "correct") {
  await page.goto(`${webOrigin}/`);
  await page.getByLabel("E-mail").fill("member@example.org");
  await page.getByLabel("Senha").fill(password);
  await page.getByLabel("Slug da organização").fill("acme");
  await page.getByRole("button", { name: "Entrar" }).click();
  if (password === "correct") {
    try {
      await page.waitForFunction(() => location.pathname === "/acme/projects" || Boolean(document.querySelector("p[role=alert]")), null, { timeout: 60_000 });
    } catch {
      throw new Error(`login did not resolve: ${JSON.stringify([...calls])}; ${page.url()}`);
    }
    if (new URL(page.url()).pathname !== "/acme/projects") {
      throw new Error(`login failed: ${JSON.stringify(await page.locator("p[role=alert]").allTextContents())}; ${JSON.stringify([...calls])}`);
    }
  } else {
    await page.locator("p[role=alert]").waitFor({ state: "visible" });
  }
}

beforeAll(async () => {
  api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handleApi });
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  webOrigin = `http://127.0.0.1:${reservation.port}`;
  reservation.stop(true);
  web = spawn({
    cmd: [process.execPath, "--bun", "next", "dev", "--hostname", "127.0.0.1", "--port", webOrigin.split(":").at(-1) as string],
    cwd: import.meta.dir,
    env: { ...process.env, FORGE_API_URL: `http://127.0.0.1:${api.port}` },
    stdout: "ignore",
    stderr: "ignore",
  });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${webOrigin}/`)).ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (Date.now() >= deadline) throw new Error("Next.js dev server did not start");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
}, 90_000);

afterAll(async () => {
  await browser?.close();
  web?.kill();
  api?.stop(true);
});

beforeEach(() => {
  availableRuns = "missing";
  delayAlpha = false;
  longTaskKey = false;
  rejectLogin = false;
  delayedPaths.clear();
  tasksUnavailable = false;
  signInRequests.length = 0;
  calls.clear();
});

test("C1 - login loads projects from authenticated organization", async () => {
  const page = await browser.newPage();
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible();
  await expect(page.getByRole("link", { name: "store" })).toBeVisible();
  expect(signInRequests).toEqual([{ email: "member@example.org", password: "correct" }]);
  expect(calls.get("GET /api/organizations/acme/projects") ?? 0).toBeGreaterThan(0);
  await page.close();
});

test("C2 - invalid login clears password and allows retry", async () => {
  const page = await browser.newPage();
  rejectLogin = true;
  await signIn(page, "wrong");
  await expect(page.locator("p[role=alert]")).toContainText("inválidos");
  await expect(page.getByLabel("Senha")).toHaveValue("");
  rejectLogin = false;
  await page.getByLabel("Senha").fill("correct");
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page.getByRole("heading", { name: "Projetos" })).toBeVisible();
  await page.close();
});

test("C3 - project slug loads tasks by project UUID", async () => {
  const page = await browser.newPage();
  await signIn(page);
  await page.getByRole("link", { name: "store" }).click({ force: true });
  await page.waitForURL((url) => url.pathname === `/acme/projects/${projectId}`, { waitUntil: "commit" });
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}$`));
  await expect(page.getByRole("link", { name: "OPS-1" })).toBeVisible();
  expect(calls.get(`GET /api/organizations/acme/projects/${projectId}/tasks`) ?? 0).toBeGreaterThan(0);
  await page.close();
});

test("C4 - task key loads runs when title is null", async () => {
  const page = await browser.newPage();
  await signIn(page);
  await page.getByRole("link", { name: "store" }).click({ force: true });
  await page.waitForURL((url) => url.pathname === `/acme/projects/${projectId}`, { waitUntil: "commit" });
  await page.getByRole("link", { name: "OPS-1" }).click({ force: true });
  await page.waitForURL((url) => url.pathname === `/acme/projects/${projectId}/tasks/${taskId}`, { waitUntil: "commit" });
  await expect(page.getByRole("heading", { name: "Tarefa OPS-1" })).toBeVisible();
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  await page.close();
});

test("C5 - each list announces loading in a status region", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  const projectPath = `projects/${projectId}`;
  const taskPath = `${projectPath}/tasks/${taskId}`;
  for (const [route, path] of [
    ["projects", "projects"],
    [projectPath, `${projectPath}/tasks`],
    [taskPath, `${taskPath}/runs`],
  ] as const) {
    const { promise, resolve } = Promise.withResolvers<void>();
    pendingList = { path, response: promise };
    try {
      await page.goto(`${webOrigin}/alpha/${route}`);
      const list = path === "projects" ? page.getByRole("main") : page.locator("main section");
      await expect(list.getByRole("status").filter({ hasText: "Carregando…" }).last()).toBeVisible();
    } finally {
      pendingList = undefined;
      resolve();
    }
  }
  await page.close();
});

test("C6 - empty catalog lists show resource-specific messages", async () => {
  const page = await browser.newPage();
  await page.goto(`${webOrigin}/`);
  await page.getByLabel("E-mail").fill("member@example.org");
  await page.getByLabel("Senha").fill("correct");
  await page.getByLabel("Slug da organização").fill("empty");
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page.getByText("Nenhum projeto")).toBeVisible();
  await page.close();
  availableRuns = "empty";
  const tasksPage = await browser.newPage();
  await tasksPage.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await tasksPage.goto(`${webOrigin}/empty/projects/${projectId}`);
  await expect(tasksPage.getByText("Nenhuma tarefa")).toBeVisible();
  await tasksPage.goto(`${webOrigin}/empty/projects/${projectId}/tasks/${taskId}`);
  await expect(tasksPage.getByText("Nenhum run")).toBeVisible();
  await tasksPage.close();
});

test("C7 - pagination appends ordered unique pages of 20", async () => {
  const page = await browser.newPage();
  await page.goto(`${webOrigin}/`);
  await page.getByLabel("E-mail").fill("member@example.org");
  await page.getByLabel("Senha").fill("correct");
  await page.getByLabel("Slug da organização").fill("many");
  await page.getByRole("button", { name: "Entrar" }).click();
  await expect(page.getByRole("link", { name: "project-20" })).toBeVisible();
  await page.getByRole("button", { name: "Carregar mais" }).click();
  await expect(page.getByRole("link", { name: "project-21" })).toBeVisible();
  expect(await page.locator("ul li a").count()).toBe(21);
  const ids = await page.locator("ul li a").evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
  expect(new Set(ids).size).toBe(21);
  expect(ids).toEqual(Array.from({ length: 21 }, (_, index) => `${webOrigin}/many/projects/${uuid(index + 1)}`));
  await page.close();
  const tasksPage = await browser.newPage();
  await tasksPage.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await tasksPage.goto(`${webOrigin}/many/projects/${projectId}`);
  await expect(tasksPage.getByRole("link", { name: "TASK-20" })).toBeVisible();
  await tasksPage.getByRole("button", { name: "Carregar mais" }).click();
  await expect(tasksPage.getByRole("link", { name: "TASK-21" })).toBeVisible();
  expect(await tasksPage.locator("section ul li a").count()).toBe(21);
  expect(await tasksPage.locator("section ul li a").allTextContents()).toEqual(Array.from({ length: 21 }, (_, index) => `TASK-${index + 1}`));
  await tasksPage.close();

  const exactPage = await browser.newPage();
  await exactPage.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await exactPage.goto(`${webOrigin}/exact20/projects`);
  await expect(exactPage.getByRole("link", { name: "project-20" })).toBeVisible();
  await expect(exactPage.getByRole("button", { name: "Carregar mais" })).toHaveCount(0);
  await exactPage.close();

  const multiPage = await browser.newPage();
  await multiPage.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await multiPage.goto(`${webOrigin}/many41/projects`);
  await expect(multiPage.getByRole("link", { name: "project-20" })).toBeVisible();
  await multiPage.getByRole("button", { name: "Carregar mais" }).click();
  await expect(multiPage.getByRole("link", { name: "project-40" })).toBeVisible();
  await multiPage.getByRole("button", { name: "Carregar mais" }).click();
  await expect(multiPage.getByRole("link", { name: "project-41" })).toBeVisible();
  const multiPageItems = await multiPage.locator("ul li a").allTextContents();
  expect(multiPageItems).toEqual(Array.from({ length: 41 }, (_, index) => `project-${index + 1}`));
  await multiPage.close();
});

test("C8 - null cursor hides load more", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects`);
  await expect(page.getByRole("link", { name: "store" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Carregar mais" })).toHaveCount(0);
  await page.close();
});

test("C9 - retry reloads only the failed list", async () => {
  tasksUnavailable = true;
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}`);
  await expect(page.locator('p[role="alert"]')).toContainText("tarefas");
  const projectReads = calls.get(`GET /api/organizations/acme/projects/${projectId}`) ?? 0;
  const tasksKey = `GET /api/organizations/acme/projects/${projectId}/tasks`;
  const listReads = calls.get(tasksKey) ?? 0;
  tasksUnavailable = false;
  await page.getByRole("button", { name: "Tentar novamente" }).click();
  await expect(page.getByRole("link", { name: "OPS-1" })).toBeVisible();
  expect(calls.get(`GET /api/organizations/acme/projects/${projectId}`) ?? 0).toBe(projectReads);
  expect(calls.get(tasksKey) ?? 0).toBeGreaterThan(listReads);
  availableRuns = "unavailable";
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Tarefa OPS-1" })).toBeVisible();
  const taskReads = calls.get(`GET /api/organizations/acme/projects/${projectId}/tasks/${taskId}`) ?? 0;
  const runReads = calls.get(`GET /api/organizations/acme/projects/${projectId}/tasks/${taskId}/runs`) ?? 0;
  availableRuns = "data";
  await page.getByRole("button", { name: "Tentar novamente" }).click();
  await expect(page.getByText(uuid(101))).toBeVisible();
  await expect(page.getByText("queued", { exact: true })).toBeVisible();
  expect(calls.get(`GET /api/organizations/acme/projects/${projectId}/tasks/${taskId}`) ?? 0).toBe(taskReads);
  expect(calls.get(`GET /api/organizations/acme/projects/${projectId}/tasks/${taskId}/runs`) ?? 0).toBeGreaterThan(runReads);
  await page.close();
});

test("C10 - sign out ends session and returns to login", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects`);
  await page.getByRole("button", { name: "Sair" }).click();
  await expect(page.getByRole("heading", { name: "Entrar no Forge" })).toBeVisible();
  expect((await page.context().cookies(webOrigin)).some((cookie) => cookie.name === "session" && cookie.value === "valid")).toBe(false);
  await page.close();
});

test("C11 - stale organization response is discarded after slug change", async () => {
  delayAlpha = true;
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/alpha/projects`);
  await expect(page.getByRole("main").getByRole("status")).toBeVisible();
  await page.goto(`${webOrigin}/beta/projects`);
  await expect(page.getByRole("link", { name: "store" })).toBeVisible();
  await expect(page.getByText("Alpha" )).toHaveCount(0);

  await page.goto(`${webOrigin}/many/projects`);
  await page.getByRole("button", { name: "Carregar mais" }).click();
  await expect(page.getByRole("link", { name: "project-21" })).toBeVisible();
  await page.goto(`${webOrigin}/acme/projects`);
  await expect(page.getByRole("link", { name: "store" })).toBeVisible();
  await expect(page.getByRole("link", { name: "project-21" })).toHaveCount(0);

  delayedPaths.add(`projects/${projectId}/tasks`);
  await page.goto(`${webOrigin}/many/projects/${projectId}`);
  await expect(page.getByRole("link", { name: "TASK-20" })).toBeVisible();
  await page.getByRole("button", { name: "Carregar mais" }).click();
  await page.goto(`${webOrigin}/acme/projects/${projectId}`);
  await expect(page.getByRole("link", { name: "OPS-1" })).toBeVisible();
  await expect(page.getByRole("link", { name: "TASK-21" })).toHaveCount(0);
  await page.close();
});

test("C12 - narrow and wide layouts have no horizontal overflow with long task key", async () => {
  const longKey = "K".repeat(200);
  longTaskKey = true;
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}`);
  await expect(page.getByRole("link", { name: longKey })).toBeVisible();
  for (const width of [360, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const dimensions = await page.evaluate(() => ({
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      overflowing: [...document.querySelectorAll("body *")]
        .filter((element) => element.scrollWidth > element.clientWidth + 2)
        .slice(0, 5)
        .map((element) => ({
          tag: element.tagName,
          className: (element as HTMLElement).className,
          text: element.textContent?.slice(0, 80),
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          wordBreak: getComputedStyle(element).wordBreak,
        })),
    }));
    expect(dimensions.scrollWidth <= dimensions.width, JSON.stringify(dimensions)).toBe(true);
  }
  await page.close();
});

test("C13 - missing runs endpoint reports unavailable and keeps catalog navigable", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  await page.getByRole("link", { name: "Projetos" }).click();
  await expect(page.getByRole("link", { name: "store" })).toBeVisible();
  await page.close();
});

test("C14 - null default repository disables workflow start", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Configure o repositório padrão")).toBeVisible();
  await expect(page.getByRole("button", { name: "Iniciar workflow" })).toHaveCount(0);
  await page.close();
});

test("C15 - no start action is exposed without runs endpoint", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Iniciar workflow" })).toHaveCount(0);
  expect([...calls.keys()].some((key) => key.startsWith("POST ") && key.endsWith("/runs"))).toBe(false);
  await page.close();
});

test("C16 - runs endpoint absence never fabricates an accepted run", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  await expect(page.getByText(uuid(101))).toHaveCount(0);
  await expect(page.locator("section").last().locator("li")).toHaveCount(0);
  await page.close();
});

test("C17 - no run write is sent without runs endpoint", async () => {
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  expect(calls.get(`POST /api/organizations/acme/projects/${projectId}/tasks/${taskId}/runs`) ?? 0).toBe(0);
  await page.close();
});

test("C18 - no run write is sent while endpoint is unavailable", async () => {
  availableRuns = "unavailable";
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  await expect(page.getByText("Execuções indisponíveis.")).toBeVisible();
  expect(calls.get(`GET /api/organizations/acme/projects/${projectId}/tasks/${taskId}/runs`) ?? 0).toBeGreaterThan(0);
  expect(calls.get(`POST /api/organizations/acme/projects/${projectId}/tasks/${taskId}/runs`) ?? 0).toBe(0);
  await page.close();
});

test("C19 - run list displays API IDs and statuses", async () => {
  availableRuns = "data";
  const page = await browser.newPage();
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  await page.goto(`${webOrigin}/acme/projects/${projectId}/tasks/${taskId}`);
  for (const run of runItems) {
    await expect(page.getByText(run.id)).toBeVisible();
    await expect(page.getByText(run.status, { exact: true })).toBeVisible();
  }
  await page.close();
});

test("C20 - private routes redirect unauthenticated users and return scoped 404s", async () => {
  const page = await browser.newPage();
  const root = await page.request.get(`${webOrigin}/`);
  expect(root.status()).toBe(200);
  for (const path of [
    "/acme/projects",
    `/acme/projects/${projectId}`,
    `/acme/projects/${projectId}/tasks/${taskId}`,
  ]) {
    const response = await page.request.get(`${webOrigin}${path}`, { maxRedirects: 0 });
    expect(response.status()).toBe(302);
    expect(response.headers().location).toBe("/");
  }
  await page.context().addCookies([{ name: "session", value: "valid", domain: "127.0.0.1", path: "/" }]);
  expect((await page.request.get(`${webOrigin}/`)).status()).toBe(200);
  for (const path of [
    "/acme/projects",
    `/acme/projects/${projectId}`,
    `/acme/projects/${projectId}/tasks/${taskId}`,
  ]) {
    expect((await page.request.get(`${webOrigin}${path}`)).status()).toBe(200);
  }
  for (const path of [
    "/outsider/projects",
    `/acme/projects/${uuid(999)}`,
    `/acme/projects/${projectId}/tasks/${uuid(998)}`,
  ]) {
    expect((await page.request.get(`${webOrigin}${path}`)).status()).toBe(404);
  }
  await page.close();
});
