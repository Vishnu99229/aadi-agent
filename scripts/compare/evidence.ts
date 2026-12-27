/**
 * The evidence of a comparison: his mail, calendars and files for one period, copied once by
 * capture.ts into one SQLite file. Every run is answered from that file and from nothing else
 * (replay.ts), so no model sees more, less or later mail than another.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import Database from "better-sqlite3";

export type Account = "work" | "personal";

export interface About {
  /** The period, ISO 8601: from its first moment up to its end, which is no longer part of it. */
  from: string;
  until: string;
  capturedAt: string;
  accounts: Account[];
  /** What the copy holds, and what Google could only show as it stood at the capture. */
  notes: string[];
}

/** What Google lists. An `event` is there once however often it repeats, an `occurrence` is one time it takes place. */
export type Kind = "message" | "draft" | "event" | "occurrence" | "file";

/** A request the evidence has no answer to, told to every model in the same words. */
export class Refused extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message);
  }
}

/** When an event starts or ends. A whole day starts at midnight in his time zone. */
export function eventTime(side: { dateTime?: string | null; date?: string | null } | undefined): number {
  return Date.parse(side?.dateTime ?? `${side?.date}T00:00:00+05:30`);
}

/** The same for two files only when every byte of them is. */
export async function fingerprint(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part as Buffer);
  return hash.digest("hex");
}

export interface EvidenceWriter {
  /** One item of a list, as Google gave it. `at` is what the list is sorted by. */
  add(account: Account, kind: Kind, id: string, at: number, item: unknown): void;
  /** What Google gives for one address, whole: a profile, an attachment, a file's contents. */
  keep(account: Account, address: string, type: string, body: Buffer): void;
  finish(about: About): void;
}

export function writeEvidence(file: string): EvidenceWriter {
  const db = new Database(file);
  // A capture that breaks off is thrown away, so nothing in it has to survive that.
  db.pragma("journal_mode = OFF");
  db.pragma("synchronous = OFF");
  db.exec(`
    CREATE TABLE about (json TEXT NOT NULL);
    CREATE TABLE item (
      account TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL,
      PRIMARY KEY (account, kind, id)
    );
    CREATE TABLE answer (
      account TEXT NOT NULL, address TEXT NOT NULL, type TEXT NOT NULL, body BLOB NOT NULL,
      PRIMARY KEY (account, address)
    );
  `);
  const item = db.prepare("INSERT OR REPLACE INTO item (account, kind, id, at, json) VALUES (?, ?, ?, ?, ?)");
  const answer = db.prepare("INSERT OR REPLACE INTO answer (account, address, type, body) VALUES (?, ?, ?, ?)");
  return {
    add: (account, kind, id, at, json) => void item.run(account, kind, id, at, JSON.stringify(json)),
    keep: (account, address, type, body) => void answer.run(account, address, type, body),
    finish: (about) => {
      db.prepare("INSERT INTO about (json) VALUES (?)").run(JSON.stringify(about));
      db.close();
    },
  };
}

export function openEvidence(file: string): Database.Database {
  return new Database(file, { readonly: true, fileMustExist: true });
}

export function aboutEvidence(file: string): About {
  const db = openEvidence(file);
  try {
    return JSON.parse(db.prepare("SELECT json FROM about").pluck().get() as string) as About;
  } finally {
    db.close();
  }
}
