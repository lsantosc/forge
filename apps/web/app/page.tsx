"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { slug as organizationSlug } from "@forge/contracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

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
          <label htmlFor="email" className="grid gap-1.5 text-sm font-medium">
            E-mail
            <Input
              autoComplete="username"
              id="email"
              name="email"
              onChange={(event) => setEmail(event.target.value)}
              required
              type="email"
              value={email}
            />
          </label>
          <label htmlFor="password" className="grid gap-1.5 text-sm font-medium">
            Senha
            <Input
              autoComplete="current-password"
              id="password"
              name="password"
              onChange={(event) => setPassword(event.target.value)}
              required
              type="password"
              value={password}
            />
          </label>
          <label htmlFor="organization-slug" className="grid gap-1.5 text-sm font-medium">
            Slug da organização
            <Input
              autoComplete="organization"
              id="organization-slug"
              name="slug"
              onChange={(event) => setSlug(event.target.value)}
              required
              value={slug}
            />
          </label>
          {error && <p className="text-sm text-red-700" role="alert">{error}</p>}
          <Button
            className="mt-2"
            disabled={pending}
            type="submit"
          >
            {pending ? "Entrando…" : "Entrar"}
          </Button>
        </form>
      </section>
    </main>
  );
}
