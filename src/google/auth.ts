import { executionBudget } from "../execution_budget.js";
import { access, readFile } from "node:fs/promises";
import { google, type Auth } from "googleapis";
import { writeDurableFile } from "../heartbeat.js";
import { trackExternalWrite } from "../lifecycle.js";
import { dataPath } from "../paths.js";
import { noteIncompleteRead } from "../receipt.js";
import { assertTestSeam } from "../test_seam.js";
import { currentTurnControl, noteMailRefused, type GmailQuota } from "../turn_stop.js";
import { COMPANY } from "../profile.js";
import { ONE_MAILBOX } from "../customer_mode.js";

export const GOOGLE_API_TIMEOUT_MS = 30_000;
google.options({ timeout: GOOGLE_API_TIMEOUT_MS });

export type GoogleAccountId = "personal" | "work";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
] as const;

/** Work account only. calendar.events is the narrowest scope that can insert/patch/delete events. Keep calendar.readonly so freebusy.query still works (that method does not list calendar.events). */
export const WORK_GOOGLE_SCOPES = [
  ...GOOGLE_SCOPES,
  "https://www.googleapis.com/auth/calendar.events",
] as const;

// Runtime files: the data folder (AADI_DATA_DIR), never the code folder.
export const GOOGLE_CREDENTIALS_PATH = dataPath("google-credentials.json");

export const GOOGLE_TOKEN_PATH = dataPath("google-token.json");

export const GOOGLE_TOKEN_WORK_PATH = dataPath("google-token-work.json");

export interface GoogleAccountConfig {
  id: GoogleAccountId;
  tag: "work" | "personal";
  label: string;
  tokenPath: string;
  tokenFile: string;
}

const ACCOUNT_CONFIGS: GoogleAccountConfig[] = [
  {
    id: "personal",
    tag: "personal",
    label: "personal (Gmail)",
    tokenPath: GOOGLE_TOKEN_PATH,
    tokenFile: "google-token.json",
  },
  {
    id: "work",
    tag: "work",
    label: `work (${COMPANY})`,
    tokenPath: GOOGLE_TOKEN_WORK_PATH,
    tokenFile: "google-token-work.json",
  },
];

/** With one mailbox a token file for another is never opened. */
export const GOOGLE_ACCOUNT_CONFIGS: GoogleAccountConfig[] =
  ACCOUNT_CONFIGS.filter((account) => account.id === "work" || !ONE_MAILBOX);

function notConnected(accountId: GoogleAccountId): Error {
  if (ONE_MAILBOX) {
    return new Error(accountId === "work" ? "Google isn't connected." : "There is only one mailbox and calendar here: work.");
  }
  return new Error(
    accountId === "work"
      ? "Google work account is not connected. Run npm run google:auth:work."
      : "Google authorization is missing. Run npm run google:auth first.",
  );
}

export interface LoadedGoogleAccount extends GoogleAccountConfig {
  client: Auth.OAuth2Client;
}

interface DesktopCredentials {
  installed?: {
    client_id?: string;
    client_secret?: string;
    redirect_uris?: string[];
  };
}

async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function loadDesktopCredentials(): Promise<{
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
}> {
  let credentials: DesktopCredentials;
  try {
    credentials = await readJsonFile<DesktopCredentials>(
      GOOGLE_CREDENTIALS_PATH,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `google-credentials.json was not found in the data folder (${GOOGLE_CREDENTIALS_PATH}).`,
      );
    }
    throw error;
  }

  const installed = credentials.installed;
  if (!installed?.client_id || !installed.client_secret) {
    throw new Error(
      "google-credentials.json must contain an OAuth Desktop client.",
    );
  }

  return {
    clientId: installed.client_id,
    clientSecret: installed.client_secret,
    redirectUri: installed.redirect_uris?.[0],
  };
}

export async function saveGoogleTokens(
  tokens: Auth.Credentials,
  tokenPath: string = GOOGLE_TOKEN_PATH,
): Promise<void> {
  let existing: Auth.Credentials = {};

  try {
    existing = await readJsonFile<Auth.Credentials>(tokenPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const merged: Auth.Credentials = {
    ...existing,
    ...tokens,
    refresh_token: tokens.refresh_token ?? existing.refresh_token,
  };

  // Atomic (temp file, fsync, rename, mode 0600): a process that stops at any moment
  // leaves the previous token file whole, never a truncated one.
  writeDurableFile(tokenPath, `${JSON.stringify(merged, null, 2)}\n`);
}

/** Token saves still running, every account's. Shutdown waits for them before exit. */
const tokenSaves = new Set<Promise<void>>();

export function pendingTokenSaves(): Array<Promise<void>> {
  return [...tokenSaves];
}

function attachTokenSaver(
  client: Auth.OAuth2Client,
  tokenPath: string,
): Auth.OAuth2Client {
  // One chain per client, so one account's saves never interleave; each writes only its own file.
  let pendingTokenWrite = Promise.resolve();
  client.on("tokens", (tokens) => {
    const save = pendingTokenWrite
      .then(() => saveGoogleTokens(tokens, tokenPath))
      .catch((error: unknown) => {
        console.error("Failed to save refreshed Google tokens:", error);
      });
    pendingTokenWrite = save;
    tokenSaves.add(save);
    void save.finally(() => tokenSaves.delete(save));
  });
  return client;
}

/** The API path of a request, without its query or body (never message content). */
function requestTarget(url: unknown): string {
  try {
    const parsed = new URL(String(url));
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return "google api";
  }
}

/**
 * Google operations that are sent as POST but only read, matched on the exact host and
 * path googleapis builds for them. Of every Google method Aadi calls, this is the only
 * one: the rest are GET reads or real changes (Calendar event insert, patch and delete;
 * Gmail draft create, update, send and delete; message send). A read-only POST not
 * listed here is treated as a write: tracked, and refused during shutdown.
 */
const READ_ONLY_POSTS: ReadonlyArray<{ operation: string; host: string; path: string }> = [
  // Busy times for the given calendars. Changes nothing.
  { operation: "calendar.freebusy.query", host: "www.googleapis.com", path: "/calendar/v3/freeBusy" },
];

/** Does this Google request change anything? Decided by the operation, not the method alone. */
export function googleRequestWrites(method: string, url: unknown): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD") {
    return false;
  }
  if (verb !== "POST") {
    return true;
  }
  try {
    const parsed = new URL(String(url));
    return !READ_ONLY_POSTS.some((read) => parsed.host === read.host && parsed.pathname === read.path);
  } catch {
    return true;
  }
}

/** What the Google library repeats by itself for a Gmail read: its own list without 429, so a quota refusal isn't tried again. */
const REPEATED_READS = [[100, 199], [408, 408], [500, 599]];
const QUOTA_REASONS: ReadonlySet<string> = new Set([
  "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded", "RATE_LIMIT_EXCEEDED",
]);

/** Gmail refused a read over its quota. Code neither waits for it nor tries it again. */
export class GmailQuotaError extends Error {
  constructor() {
    super("Gmail's quota has been reached, so this was not read. No more mail can be read for this message.");
    this.name = "GmailQuotaError";
  }
}

interface GoogleRefusal {
  response?: {
    status?: number;
    headers?: { get?(name: string): string | null };
    data?: { error?: { message?: string; errors?: Array<{ reason?: string }>; details?: Array<{ reason?: string; retryDelay?: string }> } };
  };
}

/** When Gmail refused a read over a quota or rate limit: the time it says to try again, if it gave one. */
function quotaRefusal(error: unknown): GmailQuota | undefined {
  const response = (error as GoogleRefusal | null)?.response;
  const body = response?.data?.error;
  const details = body?.details ?? [];
  const reasons = [...(body?.errors ?? []), ...details].flatMap(({ reason }) => reason ?? []);
  if (response?.status !== 429 && !(response?.status === 403 && reasons.some((reason) => QUOTA_REASONS.has(reason)))) return undefined;
  // A Retry-After header in seconds or as a date, a delay such as "12s", or a time in the message.
  const now = Date.now();
  const header = response.headers?.get?.("retry-after") ?? "";
  const named = /retry after (\d{4}-\S+?Z)/i.exec(body?.message ?? "")?.[1] ?? "";
  const times = [
    Number.isFinite(Number(header)) ? now + Number(header) * 1000 : Date.parse(header),
    ...details.map(({ retryDelay }) => now + parseFloat(retryDelay ?? "") * 1000),
    Date.parse(named),
  ].filter((at) => at > now);
  const retryAt = times.length > 0 ? Math.max(...times) : undefined;
  console.log(`gmail quota: a read was refused status=${response.status} reason=${reasons.join(",") || "none"} retry_at=${retryAt ? new Date(retryAt).toISOString() : "none"}`);
  return { ...(retryAt ? { retryAt } : {}) };
}

/**
 * One Gmail read. Refused over the quota, it puts that on the turn it belongs to, and no more
 * mail is read for that turn: its email work ends there, and he is told (bot.ts).
 */
async function readMail<T>(read: () => Promise<T>): Promise<T> {
  const turn = currentTurnControl();
  const refused = (): GmailQuotaError => {
    noteMailRefused();
    noteIncompleteRead();
    return new GmailQuotaError();
  };
  if (turn?.gmailQuota) throw refused();
  try {
    return await read();
  } catch (error) {
    const quota = quotaRefusal(error);
    if (!quota) throw error;
    if (turn) turn.gmailQuota = { ...turn.gmailQuota, ...quota };
    throw refused();
  }
}

/**
 * Every Gmail and Calendar call goes through client.request. Every request that changes
 * something (googleRequestWrites) is an external write: it is tracked until it resolves,
 * and refused before it is sent once a graceful shutdown has begun outside the current
 * turn, and never repeated by itself. A read is never tracked, refused or recorded as
 * uncertain.
 */
function trackClientWrites(client: Auth.OAuth2Client): Auth.OAuth2Client {
  const original = client.request.bind(client) as (options: unknown, callback?: unknown) => unknown;
  const tracked = (options: unknown, callback?: unknown): unknown => {
    const method = String((options as { method?: unknown } | undefined)?.method ?? "GET").toUpperCase();
    const url = (options as { url?: unknown } | undefined)?.url;
    if (!googleRequestWrites(method, url)) {
      let read = options as { signal?: AbortSignal };
      const budget = executionBudget();
      if (budget) {
        budget.check();
        read = { ...read, signal: read.signal ? AbortSignal.any([read.signal, budget.controller.signal]) : budget.controller.signal };
      }
      if (callback === undefined && requestTarget(url).startsWith("gmail.googleapis.com/")) {
        return readMail(() => original({ ...read, retryConfig: { statusCodesToRetry: REPEATED_READS } }) as Promise<unknown>);
      }
      return original(read, callback);
    }
    const target = requestTarget(url);
    // Sent once. The library would repeat a PUT or DELETE whose outcome is unknown.
    const write = trackExternalWrite({ kind: `google ${method}`, target }, () => original({ ...(options as object), retry: false }) as Promise<unknown>);
    if (typeof callback === "function") {
      void write.then(result => callback(null, result), error => callback(error));
      return;
    }
    return write;
  };
  (client as unknown as { request: typeof tracked }).request = tracked;
  return client;
}

export async function createGoogleClient(
  tokenPath: string,
  savedTokens: Auth.Credentials,
): Promise<Auth.OAuth2Client> {
  const installed = await loadDesktopCredentials();
  const client = new google.auth.OAuth2(
    installed.clientId,
    installed.clientSecret,
    installed.redirectUri,
  );
  trackClientWrites(client);
  attachTokenSaver(client, tokenPath);
  client.setCredentials(savedTokens);
  return client;
}

async function loadClientFromTokenFile(
  tokenPath: string,
): Promise<Auth.OAuth2Client> {
  let savedTokens: Auth.Credentials;
  try {
    savedTokens = await readJsonFile<Auth.Credentials>(tokenPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw notConnected(ONE_MAILBOX ? "work" : "personal");
    }
    throw error;
  }
  return createGoogleClient(tokenPath, savedTokens);
}

let loadedAccountsPromise: Promise<LoadedGoogleAccount[]> | null = null;

async function loadGoogleAccountsUncached(): Promise<LoadedGoogleAccount[]> {
  const loaded: LoadedGoogleAccount[] = [];

  for (const config of GOOGLE_ACCOUNT_CONFIGS) {
    if (!(await fileExists(config.tokenPath))) {
      if (config.id === "work") {
        console.log(
          "Google work account skipped: google-token-work.json not found.",
        );
      } else if (config.id === "personal") {
        console.warn(
          "Personal Google account not authenticated. Drive links will default to the work account.",
        );
      }
      continue;
    }

    const client = await loadClientFromTokenFile(config.tokenPath);
    loaded.push({ ...config, client });
    console.log(`Google account loaded: ${config.label}`);
  }

  return loaded;
}

export async function loadGoogleAccounts(): Promise<LoadedGoogleAccount[]> {
  if (!loadedAccountsPromise) {
    loadedAccountsPromise = loadGoogleAccountsUncached();
  }
  return loadedAccountsPromise;
}

export async function logGoogleAccounts(): Promise<void> {
  await loadGoogleAccounts();
}

export async function getGoogleClient(): Promise<Auth.OAuth2Client> {
  return getGoogleClientFor(ONE_MAILBOX ? "work" : "personal");
}

export async function getGoogleClientFor(
  accountId: GoogleAccountId,
): Promise<Auth.OAuth2Client> {
  const account = (await loadGoogleAccounts()).find(
    (item) => item.id === accountId,
  );
  if (account) {
    return account.client;
  }
  throw notConnected(accountId);
}

let testAccountHook:
  | ((accountId: GoogleAccountId) => LoadedGoogleAccount | undefined)
  | undefined;

/** Tests only: the same write gate on a fake client. */
export function trackClientWritesForTests<T extends { request: unknown }>(client: T): T {
  assertTestSeam("trackClientWritesForTests");
  return trackClientWrites(client as unknown as Auth.OAuth2Client) as unknown as T;
}

export function setGoogleAccountForTests(
  hook: ((accountId: GoogleAccountId) => LoadedGoogleAccount | undefined) | undefined,
): void {
  assertTestSeam("setGoogleAccountForTests");
  testAccountHook = hook;
}

export async function getGoogleAccount(
  accountId: GoogleAccountId,
): Promise<LoadedGoogleAccount> {
  const override = testAccountHook?.(accountId);
  if (override) {
    return override;
  }
  const account = (await loadGoogleAccounts()).find(
    (item) => item.id === accountId,
  );
  if (account) {
    return account;
  }
  throw notConnected(accountId);
}

export function parseGoogleAccountFilter(
  value: unknown,
): GoogleAccountId | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (value === "personal" || value === "work") {
    return value;
  }
  throw new Error('account must be either "personal" or "work".');
}

export async function accountsForFilter(
  filter: GoogleAccountId | undefined,
): Promise<LoadedGoogleAccount[]> {
  if (testAccountHook && filter) {
    const override = testAccountHook(filter);
    if (override) {
      return [override];
    }
  }
  const loaded = await loadGoogleAccounts();
  if (!filter) {
    return loaded;
  }
  const match = loaded.find((account) => account.id === filter);
  if (!match) {
    throw notConnected(filter);
  }
  return [match];
}

export function isGoogleNotFound(error: unknown): boolean {
  const err = error as { code?: number | string; status?: number };
  return err.code === 404 || err.status === 404;
}
