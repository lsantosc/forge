export function account(result: { account: unknown }) {
  if (!result.account) throw new Error("auth_required");
}

export async function deadline<T>(promise: Promise<T>, ms = 120000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function budget(ms = 120000) {
  const end = performance.now() + ms;
  return <T>(promise: Promise<T>) =>
    deadline(promise, Math.max(0, end - performance.now()));
}

export function report(ids: string[], results: Record<string, unknown>) {
  const rows = ids.map((prova) => {
    const value = results[prova];
    if (value === "ok" || value === "simulada" || value === "sem_suporte")
      return { prova, resultado: value, motivo: value };
    const motivo =
      value instanceof Error &&
      ["auth_required", "timeout", "prerequisite", "cancelled"].includes(
        value.message,
      )
        ? value.message
        : value === undefined
          ? "pending"
          : "failed";
    return { prova, resultado: "inconclusiva", motivo };
  });
  const pendentes = rows.filter((r) => r.resultado !== "ok").length;
  const code = rows.some((r) =>
    ["auth_required", "prerequisite"].includes(r.motivo),
  )
    ? 2
    : pendentes
      ? 1
      : 0;
  return { rows, total: ids.length, pendentes, code };
}

export type Message = {
  method?: string;
  id?: number | string;
  params?: any;
  result?: any;
  error?: { code: number };
};
export function matches(m: Message, thread: string, turn: string) {
  return (
    m.params?.threadId === thread &&
    (m.params.turnId ?? m.params.turn?.id) === turn
  );
}
export function eventsOK(events: Message[], thread: string, turn: string) {
  const methods = events
    .filter((m) => matches(m, thread, turn))
    .map((m) => m.method);
  return (
    methods.indexOf("turn/completed") === methods.length - 1 &&
    methods[0] === "turn/started" &&
    methods.slice(1, -1).some((m) => m?.startsWith("item/")) &&
    methods.at(-1) === "turn/completed"
  );
}
export function allowed(command: string, file: string) {
  if (!["negado.txt", "permitido.txt"].includes(file)) return false;
  const expected = "printf forge-17 > " + file;
  return command === expected || command === "/bin/zsh -lc '" + expected + "'";
}
