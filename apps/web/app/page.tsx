"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { slug as organizationSlug } from "@forge/contracts";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!organizationSlug.safeParse(slug).success) {
      setError("Informe um slug de organização válido.");
      return;
    }
    setPending(true);
    try {
      const response = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email, password }),
      });
      if (!response.ok) throw new Error("E-mail ou senha inválidos.");
      const session = await fetch("/api/auth/get-session", { credentials: "same-origin" });
      if (!session.ok || (await session.json()) === null) throw new Error("Sessão indisponível.");
      setPassword("");
      router.push(`/${encodeURIComponent(slug)}/projects`);
    } catch (cause) {
      setPassword("");
      setError(cause instanceof Error ? cause.message : "Não foi possível entrar.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center px-5 py-10">
      <section className="w-full rounded-xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
        <h1 className="text-2xl font-semibold tracking-tight">Entrar no Forge</h1>
        <p className="mt-2 text-sm text-slate-600">Acesse os projetos da sua organização.</p>
        <form className="mt-7 grid gap-4" onSubmit={submit}>
          <label className="grid gap-1.5 text-sm font-medium">
            E-mail
            <input
              autoComplete="username"
              className="h-10 min-w-0 rounded-md border border-slate-300 px-3 outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              name="email"
              onChange={(event) => setEmail(event.target.value)}
              required
              type="email"
              value={email}
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Senha
            <input
              autoComplete="current-password"
              className="h-10 min-w-0 rounded-md border border-slate-300 px-3 outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              name="password"
              onChange={(event) => setPassword(event.target.value)}
              required
              type="password"
              value={password}
            />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Slug da organização
            <input
              autoComplete="organization"
              className="h-10 min-w-0 rounded-md border border-slate-300 px-3 outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              name="slug"
              onChange={(event) => setSlug(event.target.value)}
              required
              value={slug}
            />
          </label>
          {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
          <button
            className="mt-2 h-10 rounded-md bg-slate-900 px-4 text-sm font-medium text-white hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50"
            disabled={pending}
            type="submit"
          >
            {pending ? "Entrando…" : "Entrar"}
          </button>
        </form>
      </section>
    </main>
  );
}
