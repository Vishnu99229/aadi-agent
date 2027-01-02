#!/usr/bin/env node
// npm run check:owner-text: nothing in src/ or prompts/ may name the owner, their company or their
// contacts. Those come from the profile (src/profile.ts). Reads files only; starts nothing.
// Takes what to look for from profile.json here, or from the tests' made-up one.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const own = join(root, "profile.json");
const profile = JSON.parse(readFileSync(existsSync(own) ? own : join(root, "scripts/fixtures/profile.json"), "utf8"));
const words = [
  profile.name, ...profile.fullName.split(" ").slice(1), profile.company.name, profile.company.domain, profile.company.address,
  ...Object.values(profile.emails).flat(), ...(profile.partnerDomains ?? []), profile.ownerOnly.repository.owner,
  profile.ownerOnly.localModelUrl,
].filter(Boolean);
const named = new RegExp(words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]);

const found = [];
for (const file of [...files(join(root, "src")), ...files(join(root, "prompts"))]) {
  const text = readFileSync(file, "utf8");
  const at = relative(root, file);
  // The line, never the word: a real profile may be in use.
  text.split("\n").forEach((line, index) => named.test(line) && found.push(`${at}:${index + 1} names the owner or their company`));
}
console.log(found.length === 0 ? "No owner text in src/ or prompts/." : found.join("\n"));
process.exit(found.length === 0 ? 0 : 1);
