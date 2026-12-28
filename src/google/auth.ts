import { executionBudget, waitForRead } from "../execution_budget.js";
import { access, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { google, type Auth } from "googleapis";
import { writeDurableFile } from "../heartbeat.js";
import { isShuttingDown, trackExternalWrite } from "../lifecycle.js";
import { dataPath } from "../paths.js";
import { assertTestSeam } from "../test_seam.js";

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

export const GOOGLE_ACCOUNT_CONFIGS: GoogleAccountConfig[] = [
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
    label: "work (Epicode)",
    tokenPath: GOOGLE_TOKEN_WORK_PATH,
    tokenFile: "google-token-work.json",
  },
];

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

/** What the Google library itself repeats within seconds: its own list without 429, which quotaBackoff waits out. */
const RETRIED_AT_ONCE = [[100, 199], [408, 408], [500, 599]];
/** Gmail counts a mailbox's reads by the minute, refused ones included, so the first wait isn't shorter. */
const QUOTA_FIRST_WAIT_MS = 4_000;
const QUOTA_LONGEST_WAIT_MS = 32_000;
/** The most one read waits for its mailbox's quota, over all its tries. */
const QUOTA_WAIT_MS = 2 * 60_000;

interface GoogleRefusal {
  response?: {
    status?: number;
    headers?: { get?(name: string): string | null };
    data?: { error?: { message?: string; errors?: Array<{ reason?: string }>; details?: Array<{ reason?: string; retryDelay?: string }> } };
  };
}

/**
 * How long Gmail asks to wait, in milliseconds, when it refused a read over its quota for the
 * moment: 0 when it names no time. Undefined for every other error, the daily limit included.
 */
function quotaRefusal(error: unknown): number | undefined {
  const response = (error as GoogleRefusal | null)?.response;
  const body = response?.data?.error;
  const details = body?.details ?? [];
  const reasons = [...(body?.errors ?? []), ...details].map(({ reason }) => reason);
  const refused = response?.status === 429 ||
    (response?.status === 403 && reasons.some((reason) => ["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED"].includes(reason ?? "")));
  if (!refused || reasons.includes("dailyLimitExceeded")) return undefined;
  // A Retry-After header in seconds or as a date, a delay such as "12s", or a time in the message.
  const header = response.headers?.get?.("retry-after") ?? "";
  const named = /retry after (\S+)/i.exec(body?.message ?? "")?.[1] ?? "";
  const asked = [
    Number.isFinite(Number(header)) ? Number(header) * 1000 : Date.parse(header) - Date.now(),
    ...details.map(({ retryDelay }) => parseFloat(retryDelay ?? "") * 1000),
    Date.parse(named) - Date.now(),
  ];
  return Math.max(0, ...asked.filter((ms) => ms > 0));
}

/**
 * Runs one mailbox's Gmail reads, and waits when Gmail refuses one over its quota for the moment:
 * as long as Gmail asks, or else longer each time. The quota is the mailbox's, so its other reads
 * wait too instead of using it up. Only for reads: nothing here ever repeats a write.
 */
function quotaBackoff(): <T>(read: () => Promise<T>) => Promise<T> {
  let pausedUntil = 0;
  return async (read) => {
    const started = Date.now();
    const giveUpAt = started + QUOTA_WAIT_MS;
    for (let wait = QUOTA_FIRST_WAIT_MS; ; wait = Math.min(wait * 2, QUOTA_LONGEST_WAIT_MS)) {
      while (pausedUntil > Date.now() && Date.now() < giveUpAt) {
        // Up to a second apart, so they don't all come back at once. Stop ends the wait.
        await waitForRead(sleep(pausedUntil - Date.now() + Math.random() * 1000));
      }
      try {
        return await read();
      } catch (error) {
        const asked = quotaRefusal(error);
        if (asked === undefined) throw error;
        const until = Date.now() + Math.max(asked, wait);
        if (until > giveUpAt || isShuttingDown()) {
          const waited = Math.round((Date.now() - started) / 1000);
          (error as Error).message = `Not read: Gmail's limit on reads for this mailbox is reached${waited > 0 ? `, also after waiting ${waited} seconds` : ""}${asked > 0 ? `, and Gmail asks to wait ${Math.ceil(asked / 1000)} more` : ""}.`;
          throw error;
        }
        if (until > pausedUntil) {
          if (pausedUntil <= Date.now()) console.log(`gmail quota: reads of one mailbox wait ${Math.round((until - Date.now()) / 1000)}s`);
          pausedUntil = until;
        }
      }
    }
  };
}

/**
 * Every Gmail and Calendar call goes through client.request. Every request that changes
 * something (googleRequestWrites) is an external write: it is tracked until it resolves,
 * and refused before it is sent once a graceful shutdown has begun outside the current
 * turn, and never repeated by itself. A read is never tracked, refused or recorded as
 * uncertain, and a Gmail read waits out the mailbox's quota.
 */
function trackClientWrites(client: Auth.OAuth2Client): Auth.OAuth2Client {
  const original = client.request.bind(client) as (options: unknown, callback?: unknown) => unknown;
  const withinQuota = quotaBackoff();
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
        return withinQuota(() => original({ ...read, retryConfig: { statusCodesToRetry: RETRIED_AT_ONCE } }) as Promise<unknown>);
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
      throw new Error(
        "Google authorization is missing. Run npm run google:auth first.",
      );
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
  return getGoogleClientFor("personal");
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
  if (accountId === "work") {
    throw new Error(
      "Google work account is not connected. Run npm run google:auth:work.",
    );
  }
  throw new Error(
    "Google authorization is missing. Run npm run google:auth first.",
  );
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
  if (accountId === "work") {
    throw new Error(
      "Google work account is not connected. Run npm run google:auth:work.",
    );
  }
  throw new Error(
    "Google authorization is missing. Run npm run google:auth first.",
  );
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
    if (filter === "work") {
      throw new Error(
        "Google work account is not connected. Run npm run google:auth:work.",
      );
    }
    throw new Error(
      "Google authorization is missing. Run npm run google:auth first.",
    );
  }
  return [match];
}

export function isGoogleNotFound(error: unknown): boolean {
  const err = error as { code?: number | string; status?: number };
  return err.code === 404 || err.status === 404;
}
