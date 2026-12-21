import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { toNodeHandler } from "better-auth/node";
import assert from "node:assert/strict";
@Module({})
class Fixture {}
const app = await NestFactory.create(Fixture, {
  logger: false,
  bodyParser: false,
  abortOnError: false,
});
try {
  const server = app.getHttpServer();
  const auth = betterAuth({
    baseURL: "http://127.0.0.1",
    secret: crypto.randomUUID() + crypto.randomUUID(),
    database: memoryAdapter({
      user: [],
      account: [],
      session: [],
      verification: [],
    }),
    emailAndPassword: { enabled: true },
  });
  app.use(toNodeHandler(auth));
  await app.listen(0, "127.0.0.1");
  const url = "http://127.0.0.1:" + server.address().port + "/api/auth/";
  const body = JSON.stringify({
    name: "Spike",
    email: "fixture@example.org",
    password: crypto.randomUUID(),
  });
  const post = (endpoint: string) =>
    fetch(url + endpoint, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json" },
    });
  const user = (await (await post("sign-up/email")).json()).user;
  const login = await post("sign-in/email");
  assert(login.ok && user.id);
  const cookie = login.headers
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .join("; ");
  const read = async (cookie: string) => {
    const res = await fetch(url + "get-session", { headers: { cookie } });
    assert(res.ok);
    return res.json();
  };
  assert.equal((await read(cookie)).user.id, user.id);
  assert.equal(await read(""), null);
  console.log(Bun.version);
} finally {
  await app.close();
}
