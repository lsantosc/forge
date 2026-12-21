import { expect, test } from "bun:test";
import { account, report, deadline, eventsOK, allowed } from "./protocol";
test("C7 auth_required", () =>
  expect(() => account({ account: null })).toThrow("auth_required"));
test("C8 simulada", () =>
  expect(report(["C6"], { C6: "simulada" }).pendentes).toBe(1));
test("C16 sentinel", () => {
  const secret = "SENTINEL_SECRET";
  expect(
    JSON.stringify(report(["C6"], { C6: new Error(secret) })),
  ).not.toContain(secret);
});
test("C18 timeout", async () => {
  const result = await deadline(new Promise(() => {}), 5).catch((e) => e);
  expect(report(["C3", "C4"], { C3: "ok", C4: result }).rows).toMatchObject([
    { resultado: "ok" },
    { resultado: "inconclusiva", motivo: "timeout" },
  ]);
});
test("C20 pending", () =>
  expect(report(["C3", "C4"], { C3: "ok" })).toMatchObject({
    total: 2,
    pendentes: 1,
  }));
test("C21 status", () =>
  expect(
    ["ok", "simulada", new Error("auth_required")].map(
      (v) => report(["C6"], { C6: v }).code,
    ),
  ).toEqual([0, 1, 2]));
test("reject unrelated events", () => {
  const events = ["turn/started", "item/started", "turn/completed"].map(
    (method) => ({ method, params: { threadId: "a", turnId: "b" } }),
  );
  expect(eventsOK(events, "a", "b")).toBe(true);
  events[1].params.turnId = "c";
  expect(eventsOK(events, "a", "b")).toBe(false);
});
test("reject extra shell actions", () => {
  expect(allowed("printf forge-17 > permitido.txt", "permitido.txt")).toBe(
    true,
  );
  expect(allowed("printf forge-17 > permitido.txt; pwd", "permitido.txt")).toBe(
    false,
  );
});

import { session } from "./codex";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("simulada: fluxo stdio com reinício e pedidos do servidor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forge17-test-"));
  const path = process.env.PATH;
  try {
    writeFileSync(
      join(dir, "codex"),
      '#!/bin/sh\nexec "' +
        process.execPath +
        '" "' +
        import.meta.dir +
        '/simulated.ts"\n',
      { mode: 0o700 },
    );
    process.env.PATH = dir + ":" + path;
    const values: Record<string, unknown> = {};
    await session(dir, dir, values, new AbortController().signal);
    expect(values).toEqual({
      C6: "ok",
      C9: "ok",
      C10: "ok",
      C11: "ok",
      C12: "ok",
      C13: "ok",
    });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});

const adr = await Bun.file(import.meta.dir + "/ADR.md").text();
const guide = await Bun.file(import.meta.dir + "/README.md").text();
test("C14 matriz", () => {
  for (const mode of [
    "chatgpt",
    "chatgptDeviceCode",
    "chatgptAuthTokens",
    "apiKey",
    "amazonBedrock",
    "amazonBedrockAccessKeys",
    "gcp",
  ]) {
    const row = adr.split("\n").find((l) => l.startsWith("| " + mode + " |"));
    expect(row?.split("|").filter((v) => v.trim())).toHaveLength(4);
  }
  expect(adr).toContain("2026-12-21");
  expect(adr).toContain("https://developers.openai.com/codex/auth/");
});
test("C15 licença", () =>
  expect(adr).toContain(
    "pendente de validação em todos os modos. Nenhum está recomendado",
  ));
test("C19 fallback", () =>
  expect(adr).toMatch(
    /sem_suporte .*Worker.create.*impede iniciar worker.*atualizar para Bun 1.4.0/,
  ));
test("C22 guia", () => {
  for (const s of [
    "bun install --frozen-lockfile",
    "login",
    "CODEX_HOME",
    "negado.txt",
    "permitido.txt",
    "auth_required",
    "down -v",
  ])
    expect(guide).toContain(s);
});
test("C23 pins", async () => {
  const pkg = await Bun.file(import.meta.dir + "/package.json").json();
  for (const v of Object.values(pkg.dependencies))
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  expect(await Bun.file(import.meta.dir + "/compose.yaml").text()).toMatch(
    /@sha256:[a-f0-9]{64}/,
  );
  const versions = JSON.parse(
    (await Bun.file(import.meta.dir + "/evidence.jsonl").text()).split("\n")[0],
  ).versions;
  for (const key of ["bun", "docker", "compose", "codex"])
    expect(guide).toContain(versions[key]);
});
test("C24 decisões", () => {
  expect(adr).toMatch(/LSAC-18[\s\S]*C2–C5.*evidence.jsonl/);
  expect(adr).toMatch(/LSAC-29[\s\S]*C6.*evidence.jsonl/);
});
