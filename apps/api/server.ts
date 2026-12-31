import { mountRunners } from "./runners.js";
import "reflect-metadata";
import { mountGithub } from "./github-http.js";
import type { LinearFetch } from "./linear.js";
import { mountCatalog } from "./catalog-http.js";
import { authorization } from "./authorization.js";
import { mountArtifacts } from "./artifacts-http.js";
import { ArtifactService, type ArtifactObjects } from "@forge/artifacts";
import { s3Artifacts } from "@forge/artifacts/s3";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { IncomingMessage, ServerResponse } from "node:http";
import { toNodeHandler } from "better-auth/node";
import { connect, identity } from "./auth.js";

@Module({})
class Api {}
const allowed = new Set([
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-out",
  "GET /api/auth/get-session",
]);
export async function createApi(
  env: NodeJS.ProcessEnv,
  artifactObjects: ArtifactObjects = s3Artifacts(env),
  linearFetch: LinearFetch = fetch,
) {
  const { config, db, sql } = connect(env);
  const auth = identity(config, db);
  const handler = toNodeHandler(auth);
  const app = await NestFactory.create(Api, {
    bodyParser: false,
    logger: false,
    abortOnError: false,
  });
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const path = req.url?.split("?")[0];
    if (!allowed.has(`${req.method} ${path}`)) return next();
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "POST" && req.headers.origin !== config.BETTER_AUTH_URL) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ code: "INVALID_ORIGIN", message: "Invalid origin" }));
    }
    req.headers["x-forge-peer"] = req.socket.remoteAddress;
    return handler(req, res);
  });
  const authorize = authorization(auth, db, config.BETTER_AUTH_URL);
  mountRunners(app, sql);
  mountCatalog(app, authorize, env, linearFetch);
  mountGithub(app, authorize, db, env);
  mountArtifacts(app, authorize, new ArtifactService(db, artifactObjects));
  return {
    app,
    authorize,
    async close() {
      try {
        await app.close();
      } finally {
        await sql.close();
      }
    },
  };
}
