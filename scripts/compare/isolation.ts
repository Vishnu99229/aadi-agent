/**
 * What makes the runs of a comparison alike apart from the evidence itself: one time for all of them,
 * no connection to anything but the models, and one answer to each lookup by meaning. one.ts sets
 * this up before it loads any of Aadi.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import Database from "better-sqlite3";

const RealDate = Date;

export interface Clock {
  /** Until this the clock stands still. From here on it runs, at its usual speed. */
  start(): void;
  /** What the time of a record really was. Some prices depend on the hour. */
  real(time: string): Date;
}

/** Sets this process's clock to `at`. Whatever is loaded after this has no other. */
export function setClock(at: number): Clock {
  let startedAt: number | undefined;
  const now = (): number => (startedAt === undefined ? at : at + RealDate.now() - startedAt);
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, given, made) => Reflect.construct(target, given.length === 0 ? [now()] : given, made) as Date,
    apply: () => new RealDate(now()).toString(),
    get: (target, name, receiver) => (name === "now" ? now : Reflect.get(target, name, receiver) as unknown),
  });
  return {
    start: () => { startedAt ??= RealDate.now(); },
    real: (time) => new RealDate(RealDate.parse(time) - at + (startedAt ?? RealDate.now())),
  };
}

/**
 * The same clock for the times a database writes and compares by itself. Like SQLite's own, both
 * are worked out once for a statement, not again for every row.
 */
export function setDatabaseClock(db: Database.Database): void {
  const sqlite = new Database(":memory:");
  const now = (): string => new Date().toISOString().slice(0, 19).replace("T", " ");
  db.function("current_timestamp", { deterministic: true }, now);
  db.function("datetime", { deterministic: true, varargs: true }, (time: unknown = "now", ...changes: unknown[]) =>
    sqlite.prepare(`SELECT datetime(${[time, ...changes].map(() => "?").join(", ")})`).pluck().get(time === "now" ? now() : time, ...changes));
}

/** Where the models are (src/llm.ts). */
const MODEL_HOSTS: ReadonlySet<unknown> = new Set([
  "api.deepseek.com", "generativelanguage.googleapis.com", "api.anthropic.com", "api.openai.com", "api.moonshot.ai",
]);

/** Refuses every connection of this process but those to the models. All of Node's go through this one function. */
export function reachOnlyModels(): void {
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (this: Socket, ...given: unknown[]) {
    const target = (Array.isArray(given[0]) ? given[0][0] : given[0]) as { host?: unknown } | null | undefined;
    if (!MODEL_HOSTS.has(target?.host)) throw new Error("Refused: a comparison run reaches nothing but the models.");
    return Reflect.apply(connect, this, given) as Socket;
  } as typeof connect;
}

/**
 * Searching memories and chat by meaning asks Google's embedding model for each text. The first run
 * that asks for a text keeps the answer in `folder`, and the others get that same one. Returns how
 * many lookups failed so far: a run with one saw less than the others.
 */
export function keepMeanings(folder: string): () => number {
  const send = globalThis.fetch;
  let failed = 0;
  globalThis.fetch = async (input, init) => {
    const address = String(input instanceof Request ? input.url : input);
    if (!address.endsWith(":batchEmbedContents")) return send(input, init);
    const kept = join(folder, `${createHash("sha256").update(`${address}\n${String(init?.body)}`).digest("hex")}.json`);
    if (!existsSync(kept)) {
      try {
        const response = await send(input, init);
        if (!response.ok) {
          failed += 1;
          return response;
        }
        writeFileSync(kept, await response.text(), { mode: 0o600 });
      } catch (error) {
        failed += 1;
        throw error;
      }
    }
    return new Response(readFileSync(kept, "utf8"), { headers: { "content-type": "application/json" } });
  };
  return () => failed;
}
