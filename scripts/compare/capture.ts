/**
 * Copies the evidence of a comparison, once, for all its runs: his mail, calendars and Drive files
 * for one period. docs/MODEL_COMPARISON.md says how it is used. It only reads from Google.
 *
 *   npm run compare:capture -- --data ~/aadi-copy --from 2026-10-15T00:00:00+05:30 --until 2026-12-27T18:00:00+05:30
 *       Says what it would copy, and stops there. Google isn't asked for anything.
 *
 *   COMPARE_CAPTURE_APPROVED=yes npm run compare:capture -- …
 *       Copies it. The copy holds his private mail, so this needs his own approval, apart from the
 *       one for a paid run, and the copy is deleted after the comparison.
 *       --evidence <file> says where it goes (local/compare/evidence.db).
 *       --files <id,id> adds the contents of Drive files that weren't changed in the period.
 */
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { calendar_v3, drive_v3 } from "googleapis";
import { flag, keepOutOfGit, path, stop, TAKEN_AWAY } from "./cli.ts";
import { eventTime, fingerprint, writeEvidence } from "./evidence.ts";

/** Requests at once: Google allows a mailbox about 250 units a second, and a conversation takes 10. */
const TOGETHER = 4;
/** How far ahead of the period's end his calendar is copied. */
const AHEAD_MS = 366 * 24 * 60 * 60_000;
const FILE_FIELDS = "id, name, mimeType, size, webViewLink, modifiedTime";
/** Google's own documents, which Aadi reads as text. */
const EDITOR_FILES = ["document", "presentation", "spreadsheet"].map((kind) => `application/vnd.google-apps.${kind}`);

function moment(name: string): number {
  const written = flag(name) ?? "";
  const at = /(?:Z|[+-]\d\d:\d\d)$/.test(written) ? Date.parse(written) : NaN;
  return Number.isNaN(at) ? stop(`--${name}: a time with its zone is needed, such as 2026-12-27T18:00:00+05:30.`) : at;
}

const data = path(flag("data")) ?? stop("--data: a folder with .env and his Google sign-in is needed. See docs/MODEL_COMPARISON.md.");
const [from, until] = [moment("from"), moment("until")];
if (from >= until) stop("--from has to come before --until.");
if (until > Date.now()) stop("--until is still ahead, so mail could yet arrive before it.");
for (const name of [".env", "google-credentials.json"]) {
  if (!existsSync(join(data, name))) stop(`${data} has no ${name}.`);
}
const file = path(flag("evidence")) ?? resolve("local/compare/evidence.db");
const askedFiles = (flag("files") ?? "").split(",").map((id) => id.trim()).filter(Boolean);
const period = `${new Date(from).toISOString()} to ${new Date(until).toISOString()}`;
console.log(`For each mailbox signed in at ${data}, from ${period}: every conversation with an email in it, its attachments and drafts, his calendar, the names of his Drive files and the contents of those changed in that time. It goes to ${file}.`);
if (process.env.COMPARE_CAPTURE_APPROVED !== "yes") {
  console.log("Nothing was read. This is private mail: with his approval, set COMPARE_CAPTURE_APPROVED=yes.");
  process.exit(0);
}

process.umask(0o077);
mkdirSync(dirname(file), { recursive: true });
keepOutOfGit(file);
if (existsSync(file)) stop(`${file} is there already. All runs of a comparison use one capture: delete it, or name another with --evidence.`);

Object.assign(process.env, TAKEN_AWAY, { AADI_DATA_DIR: data, AADI_DB_PATH: ":memory:" });
await import("../../src/config.ts");
const { google } = await import("googleapis");
const { GOOGLE_API_TIMEOUT_MS, isGoogleNotFound, loadGoogleAccounts, pendingTokenSaves } = await import("../../src/google/auth.ts");
const { attachmentTooLarge, collectAttachmentParts } = await import("../../src/gmail_attachments.ts");
const { isSupportedAttachment } = await import("../../src/document_types.ts");
const { fetchDriveFile } = await import("../../src/google/drive.ts");

google.options({
  timeout: GOOGLE_API_TIMEOUT_MS,
  // Too many requests at once is a 403 or a 429, and passes.
  retryConfig: { retry: 6, retryDelay: 500, statusCodesToRetry: [[403, 403], [408, 408], [429, 429], [500, 599]] },
  adapter: (options, send) => {
    if ((options.method ?? "GET").toUpperCase() !== "GET") throw new Error("Refused: a capture only reads.");
    return send(options);
  },
});

/** What was copied and what wasn't, counted under the words the result shows it in. */
const counted = new Map<string, number>();
const count = (what: string): void => void counted.set(what, (counted.get(what) ?? 0) + 1);

/** Goes through a list a few at a time. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const waiting = items.values();
  await Promise.all(Array.from({ length: TOGETHER }, async () => {
    for (const item of waiting) await work(item);
  }));
}

/** Every page of a list. */
async function pages<T extends { nextPageToken?: string | null }>(ask: (pageToken?: string) => Promise<{ data: T }>, take: (page: T) => void): Promise<void> {
  let pageToken: string | undefined;
  do {
    const { data: listed } = await ask(pageToken);
    take(listed);
    pageToken = listed.nextPageToken ?? undefined;
  } while (pageToken);
}

/** Nothing for what was deleted after it was listed. */
async function unlessGone<T>(asked: Promise<T>): Promise<T | undefined> {
  try {
    return await asked;
  } catch (error) {
    if (!isGoogleNotFound(error)) throw error;
    count("things deleted while the capture ran, left out");
    return undefined;
  }
}

const part = `${file}.part`;
rmSync(part, { force: true });
process.on("SIGINT", () => {
  rmSync(part, { force: true });
  stop("Stopped by hand. Nothing was kept.");
});
const out = writeEvidence(part);
try {
  const accounts = await loadGoogleAccounts();
  if (accounts.length === 0) throw new Error("no mailbox is signed in there");
  for (const { id: account, client } of accounts) {
    const keep = (address: string, answer: unknown): void => out.keep(account, address, "application/json", Buffer.from(JSON.stringify(answer)));

    // ---- Mail: whole conversations, without what came after the period.
    const gmail = google.gmail({ version: "v1", auth: client });
    const me = { userId: "me" };
    keep("profile", (await gmail.users.getProfile(me)).data);
    keep("settings/sendAs", (await gmail.users.settings.sendAs.list(me)).data);
    keep("labels", (await gmail.users.labels.list(me)).data);

    const conversations = new Set<string>();
    const q = `after:${Math.floor(from / 1000)} before:${Math.ceil(until / 1000)}`;
    await pages((pageToken) => gmail.users.messages.list({ ...me, q, includeSpamTrash: true, maxResults: 500, pageToken }), ({ messages = [] }) => {
      for (const { threadId } of messages) if (threadId) conversations.add(threadId);
    });
    console.log(`${account}: ${conversations.size} conversations`);

    const copied = new Set<string>();
    const attachments: string[] = [];
    await each([...conversations], async (id) => {
      const conversation = await unlessGone(gmail.users.threads.get({ ...me, id, format: "full" }));
      for (const message of conversation?.data.messages ?? []) {
        const at = Number(message.internalDate);
        if (!message.id || !(at < until)) continue;
        out.add(account, "message", message.id, at, message);
        copied.add(message.id);
        count("emails");
        for (const { attachmentId, filename, mimeType, size } of collectAttachmentParts(message.payload)) {
          if (!attachmentId) continue;
          if (isSupportedAttachment(filename, mimeType) && !attachmentTooLarge(size)) attachments.push(`messages/${message.id}/attachments/${attachmentId}`);
          else count("attachments Aadi can't open or that are over 25 MB, left out");
        }
      }
    });
    await each(attachments, async (address) => {
      const [, messageId, , id] = address.split("/");
      const attachment = await unlessGone(gmail.users.messages.attachments.get({ ...me, messageId, id }));
      if (!attachment) return;
      keep(address, attachment.data);
      count("attachments");
    });
    await pages((pageToken) => gmail.users.drafts.list({ ...me, maxResults: 500, pageToken }), ({ drafts = [] }) => {
      for (const { id, message } of drafts) {
        if (!id || !message?.id) continue;
        if (copied.has(message.id)) {
          out.add(account, "draft", id, 0, { id, message: { id: message.id, threadId: message.threadId } });
          count("drafts");
        } else {
          count("drafts last saved outside the period, left out");
        }
      }
    });

    // ---- Calendar: every event once, and every time each takes place.
    const calendar = google.calendar({ version: "v3", auth: client });
    const primary = { calendarId: "primary", timeZone: "Asia/Kolkata", maxResults: 2500 };
    const take = (kind: "event" | "occurrence") => ({ items = [] }: calendar_v3.Schema$Events): void => {
      for (const event of items) {
        if (!event.id) continue;
        if (Date.parse(event.created ?? "") >= until) {
          if (kind === "event") count("events made after the period, left out");
          continue;
        }
        if (kind === "event") count(Date.parse(event.updated ?? "") >= until ? "events changed after the period, copied as they are now" : "events");
        out.add(account, kind, event.id, eventTime(event.start) || 0, event);
      }
    };
    await pages((pageToken) => calendar.events.list({ ...primary, pageToken }), take("event"));
    const timeMax = new Date(until + AHEAD_MS).toISOString();
    await pages((pageToken) => calendar.events.list({ ...primary, singleEvents: true, orderBy: "startTime", timeMax, pageToken }), take("occurrence"));

    // ---- Drive: the names of all files, and what those changed in the period say.
    const drive = google.drive({ version: "v3", auth: client });
    const files: drive_v3.Schema$File[] = [];
    await pages((pageToken) => drive.files.list({
      q: `trashed = false and modifiedTime < '${new Date(until).toISOString()}'`,
      fields: `nextPageToken, files(${FILE_FIELDS})`,
      orderBy: "modifiedTime desc", pageSize: 1000, supportsAllDrives: true, includeItemsFromAllDrives: true, pageToken,
    }), (page) => void files.push(...page.files ?? []));
    for (const listed of files) {
      if (listed.id) out.add(account, "file", listed.id, Date.parse(listed.modifiedTime ?? "") || 0, listed);
      count("names of Drive files");
    }
    const changed = files.filter(({ id, name, mimeType, size, modifiedTime }) =>
      id && !askedFiles.includes(id) && Date.parse(modifiedTime ?? "") >= from &&
      (EDITOR_FILES.includes(mimeType ?? "") || (isSupportedAttachment(name ?? "", mimeType ?? "") && !attachmentTooLarge(Number(size)))));
    await each([...changed.map(({ id }) => id!), ...askedFiles], async (id) => {
      try {
        const read = await fetchDriveFile(id, account);
        out.keep(account, `files/${id}`, read.text === undefined ? read.ingestMimeType : "text/plain; charset=UTF-8", Buffer.from(read.text ?? read.bytes ?? ""));
        // One that is only shared by its link isn't on the list.
        if (!files.some((listed) => listed.id === id)) out.add(account, "file", id, 0, { id, name: read.fileName, mimeType: read.mimeType, webViewLink: read.webViewLink });
        count("contents of Drive files");
      } catch {
        count("Drive files that couldn't be read, left out");
      }
    });
  }
  out.finish({
    from: new Date(from).toISOString(), until: new Date(until).toISOString(), capturedAt: new Date().toISOString(),
    accounts: accounts.map(({ id }) => id),
    notes: [
      ...[...counted].map(([what, number]) => `${number} ${what}`),
      "Labels, the bin, events and files are as Google had them at the capture. What was deleted before it isn't here.",
      "An email from before the period is here only when its conversation went on in the period.",
    ],
  });
  await Promise.all(pendingTokenSaves());
  renameSync(part, file);
} catch (error) {
  rmSync(part, { force: true });
  stop(`The capture broke off, and nothing was kept: ${error instanceof Error ? error.message : "it failed"}`);
}
console.log([
  ...[...counted].map(([what, number]) => `${number} ${what}`),
  `Fingerprint ${(await fingerprint(file)).slice(0, 12)}. This holds his private mail: keep it to yourself, and delete ${file} after the comparison.`,
  `The Google sign-in in ${data} isn't needed for the runs: delete google-*.json there now.`,
].join("\n"));
process.exit(0);
