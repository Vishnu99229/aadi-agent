/**
 * A static check of the code, never of messages: no real provider model id may
 * appear in src/ or prompts/. Every model is a role in Settings → Models.
 * It fails on a planted id, so a check that can't see anything can't pass.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The shapes real provider model ids take. Fake test ids (test-model-a) match none. */
const REAL_MODEL_ID = new RegExp(
  [
    String.raw`\bclaude-(?:opus|sonnet|haiku|instant|\d)[\w.-]*`,
    String.raw`\bgpt-\d[\w.-]*`,
    String.raw`\bo\d-(?:mini|pro|preview)\b`,
    String.raw`\bgemini-\d[\w.-]*`,
    String.raw`\bgemini-embedding[\w-]*`,
    String.raw`\btext-embedding-[\w-]+`,
    String.raw`\bdeepseek-(?:chat|reasoner|coder|flash|v\d)[\w.-]*`,
    String.raw`\bkimi-k\d[\w.-]*`,
    String.raw`\bmoonshot-v\d[\w.-]*`,
    String.raw`\bgemma\d[\w.:-]*`,
    String.raw`\bllama\d[\w.:-]*`,
    String.raw`\bqwen\d[\w.:-]*`,
    String.raw`\bbulbul:[\w.-]+`,
    String.raw`\bsaaras:[\w.-]+`,
    String.raw`\bsaarika:[\w.-]+`,
    String.raw`\bbge-m3\b`,
    String.raw`\bweb_search_20\d{6}\b`,
  ].join("|"),
  "i",
);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

export function findModelIds(dirs: readonly string[]): string[] {
  const hits: string[] = [];
  for (const dir of dirs) {
    for (const file of files(dir)) {
      readFileSync(file, "utf8").split("\n").forEach((line, index) => {
        const match = REAL_MODEL_ID.exec(line);
        if (match) {
          hits.push(`${file}:${index + 1}: ${match[0]}`);
        }
      });
    }
  }
  return hits;
}

// A planted id is found, so the check below is not passing by seeing nothing.
const planted = mkdtempSync(join(tmpdir(), "aadi-model-ids-"));
try {
  writeFileSync(join(planted, "planted.ts"), 'const model = "claude-sonnet-9-9";\n');
  writeFileSync(join(planted, "clean.ts"), 'const model = getRoleModel("conversation_summary");\n');
  const hits = findModelIds([planted]);
  assert.equal(hits.length, 1, `the planted id is found, and only it (${hits.join(", ")})`);
  assert.match(hits[0]!, /planted\.ts:1: claude-sonnet-9-9/);
  assert.deepEqual(findModelIds([join(planted)]).filter((hit) => hit.includes("clean.ts")), [], "a role lookup is not a model id");
} finally {
  rmSync(planted, { recursive: true, force: true });
}

const found = findModelIds(["src", "prompts"]);
if (found.length > 0) {
  console.error(`Real model ids in src/ or prompts/ (set models in Settings → Models instead):\n${found.join("\n")}`);
  process.exit(1);
}
console.log("No real model ids in src/ or prompts/.");
