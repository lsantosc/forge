"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { catalogRequest, RequestError, schemas } from "../lib/catalog-client";

type Project = z.infer<typeof schemas.project>;
type Task = z.infer<typeof schemas.task>;
type Run = { id: string; status: "queued" | "running" | "awaiting_approval" | "succeeded" | "failed" | "cancelled" };
const runsSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      id: schemas.uuid,
      status: z.enum(["queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled"]),
    }),
  ),
  nextCursor: schemas.uuid.nullable(),
});

function useResource<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);
  useEffect(() => {
    // The counter is the explicit retry trigger for this effect.
    void attempt;
    const controller = new AbortController();
    let current = true;
    setLoading(true);
    setError(undefined);
    setValue(undefined);
    void read(controller.signal).then(
      (next) => {
        if (current) setValue(next);
      },
      (cause) => {
        if (current && !controller.signal.aborted) setError(cause);
      },
    ).finally(() => {
      if (current) setLoading(false);
    });
    return () => {
      current = false;
      controller.abort();
    };
  }, [attempt, read]);

  return { value, error, loading, retry };
}

function SignOut() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  async function signOut() {
    setPending(true);
    try {
      const response = await fetch("/api/auth/sign-out", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: "{}",
      });
      if (!response.ok) throw new Error();
      router.replace("/");
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }
  return (
    <div>
      {error && <p className="mb-2 text-sm text-red-700" role="alert">Não foi possível sair. Tente novamente.</p>}
      <button type="button" className="rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600" disabled={pending} onClick={signOut}>Sair</button>
    </div>
  );
}

function Frame({ slug, children }: { slug: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto min-h-screen max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
      <header className="mb-8 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-5">
        <div className="min-w-0">
          <Link className="text-sm font-semibold text-slate-900" href={`/${encodeURIComponent(slug)}/projects`}>Forge</Link>
          <p className="mt-1 break-all text-sm text-slate-600">Organização: {slug}</p>
        </div>
        <SignOut />
      </header>
      {children}
    </main>
  );
}

function Retry({ retry }: { retry: () => void }) {
  return <button type="button" className="mt-3 rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600" onClick={retry}>Tentar novamente</button>;
}

function ProjectsList({ slug }: { slug: string }) {
  const router = useRouter();
  const read = useCallback((signal: AbortSignal) => catalogRequest(slug, "/projects?limit=20", schemas.projects, signal), [slug]);
  const { value, error, loading, retry } = useResource(read);
  const [more, setMore] = useState<Project[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  async function loadMore() {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await catalogRequest(slug, `/projects?limit=20&after=${encodeURIComponent(cursor)}`, schemas.projects);
      const existing = new Set([...(value?.items ?? []), ...more].map((project) => project.id));
      setMore((current) => [...current, ...page.items.filter((project) => !existing.has(project.id))]);
      setCursor(page.nextCursor);
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 401) router.replace("/");
    } finally {
      setLoadingMore(false);
    }
  }

  useEffect(() => {
    if (value) setCursor(value.nextCursor);
  }, [value]);

  if (loading) return <p role="status">Carregando…</p>;
  if (error) return <section><p role="alert">Não foi possível carregar projetos.</p><Retry retry={retry} /></section>;
  const projects = [...(value?.items ?? []), ...more];
  return (
    <section>
      <h1 className="text-2xl font-semibold tracking-tight">Projetos</h1>
      {projects.length === 0 ? <p className="mt-5 text-slate-600">Nenhum projeto</p> : (
        <ul className="mt-5 grid gap-3 sm:grid-cols-2">
          {projects.map((project) => <li key={project.id} className="min-w-0 rounded-lg border border-slate-200 bg-white p-4"><Link className="block break-all font-medium text-blue-800 underline-offset-4 hover:underline" href={`/${encodeURIComponent(slug)}/projects/${project.id}`}>{project.slug}</Link></li>)}
        </ul>
      )}
      {cursor && <button type="button" className="mt-5 rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50" disabled={loadingMore} onClick={loadMore}>{loadingMore ? "Carregando…" : "Carregar mais"}</button>}
    </section>
  );
}

export function Projects({ slug }: { slug: string }) {
  return <Frame slug={slug}><ProjectsList slug={slug} /></Frame>;
}

export function ProjectTasks({ slug, projectId }: { slug: string; projectId: string }) {
  const router = useRouter();
  const projectRead = useCallback((signal: AbortSignal) => catalogRequest(slug, `/projects/${projectId}`, schemas.project, signal), [slug, projectId]);
  const tasksRead = useCallback((signal: AbortSignal) => catalogRequest(slug, `/projects/${projectId}/tasks?limit=20`, schemas.tasks, signal), [slug, projectId]);
  const project = useResource(projectRead);
  const tasks = useResource(tasksRead);
  const [moreTasks, setMoreTasks] = useState<Task[]>([]);
  const [taskCursor, setTaskCursor] = useState<string | null>(null);
  const [loadingMoreTasks, setLoadingMoreTasks] = useState(false);
  const [taskPageError, setTaskPageError] = useState(false);
  useEffect(() => {
    if (tasks.value) {
      setMoreTasks([]);
      setTaskCursor(tasks.value.nextCursor);
      setTaskPageError(false);
    }
  }, [tasks.value]);
  useEffect(() => {
    if ([project.error, tasks.error].some((error) => error instanceof RequestError && error.status === 401)) router.replace("/");
  }, [project.error, tasks.error, router]);

  async function loadMoreTasks() {
    if (!taskCursor || loadingMoreTasks) return;
    setLoadingMoreTasks(true);
    setTaskPageError(false);
    try {
      const page = await catalogRequest(slug, `/projects/${projectId}/tasks?limit=20&after=${encodeURIComponent(taskCursor)}`, schemas.tasks);
      const existing = new Set([...(tasks.value?.items ?? []), ...moreTasks].map((item) => item.id));
      setMoreTasks((current) => [...current, ...page.items.filter((item) => !existing.has(item.id))]);
      setTaskCursor(page.nextCursor);
    } catch {
      setTaskPageError(true);
    } finally {
      setLoadingMoreTasks(false);
    }
  }
  const taskItems = [...(tasks.value?.items ?? []), ...moreTasks];

  return (
    <Frame slug={slug}>
      <nav aria-label="Navegação" className="mb-5 text-sm text-slate-600"><Link className="underline" href={`/${encodeURIComponent(slug)}/projects`}>Projetos</Link>{project.value && <span> / {project.value.slug}</span>}</nav>
      {project.loading ? <p role="status">Carregando…</p> : project.error ? <p role="alert">Projeto não encontrado.</p> : <h1 className="text-2xl font-semibold tracking-tight">{project.value?.slug}</h1>}
      <section className="mt-6">
        <h2 className="text-lg font-semibold">Tarefas</h2>
        {tasks.loading ? <p className="mt-3" role="status">Carregando…</p> : tasks.error ? <><p className="mt-3" role="alert">Não foi possível carregar tarefas.</p><Retry retry={tasks.retry} /></> : taskItems.length ? (
          <ul className="mt-4 grid gap-3">
            {taskItems.map((task) => <li key={task.id} className="min-w-0 rounded-lg border border-slate-200 bg-white p-4"><Link className="block break-all font-medium text-blue-800 underline-offset-4 hover:underline" href={`/${encodeURIComponent(slug)}/projects/${projectId}/tasks/${task.id}`}>{task.key}</Link>{task.title && <p className="mt-1 break-words text-sm text-slate-600">{task.title}</p>}</li>)}
          </ul>
        ) : <p className="mt-3 text-slate-600">Nenhuma tarefa</p>}
        {taskPageError && <p role="alert" className="mt-3 text-sm text-red-700">Não foi possível carregar mais tarefas.</p>}
        {taskCursor && <button type="button" className="mt-4 rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50" disabled={loadingMoreTasks} onClick={loadMoreTasks}>{loadingMoreTasks ? "Carregando…" : "Carregar mais"}</button>}
      </section>
    </Frame>
  );
}

export function TaskRuns({ slug, projectId, taskId }: { slug: string; projectId: string; taskId: string }) {
  const router = useRouter();
  const taskRead = useCallback((signal: AbortSignal) => catalogRequest(slug, `/projects/${projectId}/tasks/${taskId}`, schemas.task, signal), [slug, projectId, taskId]);
  const configurationRead = useCallback((signal: AbortSignal) => catalogRequest(slug, `/projects/${projectId}/configuration`, schemas.configuration, signal), [slug, projectId]);
  const runsRead = useCallback((signal: AbortSignal) => catalogRequest(slug, `/projects/${projectId}/tasks/${taskId}/runs?limit=20`, runsSchema, signal), [slug, projectId, taskId]);
  const task = useResource(taskRead);
  const configuration = useResource(configurationRead);
  const runs = useResource(runsRead);
  useEffect(() => {
    if ([task.error, configuration.error].some((error) => error instanceof RequestError && error.status === 401)) router.replace("/");
  }, [task.error, configuration.error, router]);

  return (
    <Frame slug={slug}>
      <nav aria-label="Navegação" className="mb-5 text-sm text-slate-600"><Link className="underline" href={`/${encodeURIComponent(slug)}/projects`}>Projetos</Link> / <Link className="underline" href={`/${encodeURIComponent(slug)}/projects/${projectId}`}>Tarefas</Link></nav>
      {task.loading ? <p role="status">Carregando…</p> : task.error ? <p role="alert">Tarefa não encontrada.</p> : <h1 className="break-all text-2xl font-semibold tracking-tight">Tarefa {task.value?.key}</h1>}
      {task.value?.title && <p className="mt-2 break-words text-slate-600">{task.value.title}</p>}
      <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4 sm:p-5">
        <h2 className="text-lg font-semibold">Runs</h2>
        {configuration.loading ? <p className="mt-3" role="status">Carregando…</p> : configuration.error ? <p className="mt-3 text-slate-600">Configuração do repositório indisponível.</p> : configuration.value?.defaultRepositoryId === null && <p className="mt-3 text-amber-800">Configure o repositório padrão</p>}
        {runs.loading ? <p className="mt-3" role="status">Carregando…</p> : runs.error ? <><p className="mt-3 text-slate-600">Execuções indisponíveis.</p><Retry retry={runs.retry} /></> : runs.value?.items.length ? <ul className="mt-4 grid gap-2">{runs.value.items.map((run: Run) => <li className="min-w-0 rounded-md border border-slate-200 px-3 py-2 text-sm" key={run.id}><span className="break-all">{run.id}</span><span className="ml-2 font-medium">{run.status}</span></li>)}</ul> : <p className="mt-3 text-slate-600">Nenhum run</p>}
      </section>
    </Frame>
  );
}
