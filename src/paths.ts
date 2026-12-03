import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where Aadi's code lives (the repo checkout, or one release folder) and where its
 * runtime files live (AADI_DATA_DIR). Code and assets (prompts/, docs/) resolve from
 * the app root; every file Aadi reads or writes at runtime resolves from the data dir.
 */

/** The folder holding package.json, prompts/ and src/ or dist/ for the running code. */
export function appRoot(): string {
  return resolve(fileURLToPath(new URL("..", import.meta.url)));
}

/** True when the running code is one folder of ~/aadi/releases/. */
export function isReleaseFolder(root: string = appRoot()): boolean {
  return basename(dirname(root)) === "releases";
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The runtime-data folder. AADI_DATA_DIR when set; otherwise the working folder, as
 * before (a local checkout keeps .env and aadi.db at its root). A release never holds
 * runtime files, so running from one requires AADI_DATA_DIR outside it.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env, root: string = appRoot()): string {
  const configured = env.AADI_DATA_DIR?.trim();
  const release = isReleaseFolder(root);
  if (!configured) {
    if (release) {
      throw new Error("AADI_DATA_DIR is not set. A release folder never holds runtime files; start Aadi through scripts/phone/supervise.sh.");
    }
    return resolve(process.cwd());
  }
  const dir = resolve(configured);
  if (release && inside(dir, root)) {
    throw new Error(`AADI_DATA_DIR (${dir}) is inside the release folder ${root}. Runtime files must live outside every release.`);
  }
  return dir;
}

/** A runtime file in the data folder. */
export function dataPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), name);
}

/** The SQLite file: AADI_DB_PATH when set (tests use :memory:), else aadi.db in the data folder. */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AADI_DB_PATH?.trim() || dataPath("aadi.db", env);
}

export const RELEASE_SHA_FILE = "RELEASE_SHA";

/**
 * The full commit this code was built from: the RELEASE_SHA file the deploy writes
 * into a release, else the checkout's HEAD. Empty when neither is known.
 */
export function releaseSha(root: string = appRoot()): string {
  const file = join(root, RELEASE_SHA_FILE);
  if (existsSync(file)) {
    try {
      const sha = readFileSync(file, "utf8").trim().toLowerCase();
      if (/^[0-9a-f]{40}$/.test(sha)) {
        return sha;
      }
    } catch {
      // fall through to the checkout
    }
  }
  return localHeadSha(root);
}

function localHeadSha(root: string): string {
  try {
    const gitDir = join(root, ".git");
    if (!existsSync(gitDir)) {
      return "";
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{40}$/i.test(head)) {
      return head.toLowerCase();
    }
    const ref = head.startsWith("ref: ") ? head.slice(5).trim() : "";
    if (!ref) {
      return "";
    }
    const loose = join(gitDir, ref);
    if (existsSync(loose)) {
      const sha = readFileSync(loose, "utf8").trim().toLowerCase();
      return /^[0-9a-f]{40}$/.test(sha) ? sha : "";
    }
    const packed = join(gitDir, "packed-refs");
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, "utf8").split("\n")) {
        const [sha, name] = line.trim().split(" ");
        if (name === ref && sha && /^[0-9a-f]{40}$/i.test(sha)) {
          return sha.toLowerCase();
        }
      }
    }
  } catch {
    // unknown
  }
  return "";
}
