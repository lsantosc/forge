import { createApi } from "./server.js";
try {
  const api = await createApi(process.env);
  await api.app.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? "127.0.0.1");
  console.log(`api listening ${await api.app.getUrl()}`);
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void api.close());
} catch {
  console.error("api startup failed");
  process.exitCode = 1;
}
