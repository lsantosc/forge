import { dirname } from "node:path";

// Bun 1.4.0 pode aceitar --frozen-lockfile quando outro pacote já usa a dependência.
const { workspaces } = Bun.JSONC.parse(await Bun.file("bun.lock").text());

for (const path of ["package.json", ...new Bun.Glob("{apps,packages}/*/package.json").scanSync()]) {
  const manifest = await Bun.file(path).json();
  const locked = workspaces[path === "package.json" ? "" : dirname(path)];
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (!locked || !Bun.deepEquals(manifest[field] ?? {}, locked[field] ?? {})) {
      throw new Error(`${path}: ${field} diverge de bun.lock (frozen). Revise com bun install.`);
    }
  }
}
