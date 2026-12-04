// Opens the database file at AADI_DB_PATH the way a release does: its migrations run on
// import. With "startup" it also runs Aadi's startup reconciliation; with "check" it runs
// the deploy's release check. Prints one JSON line. Used by test-command-claims.ts.
const { reconcileCommandClaims } = await import("../../src/db.ts");
const { checkUnresolvedWrites } = await import("../../src/release_check.ts");

const mode = process.argv[2] ?? "open";
const moved = mode === "startup" ? reconcileCommandClaims("startup") : [];
const unresolved = mode === "check"
  ? checkUnresolvedWrites().unresolved.filter((write) => write.table === "command_sends").map((write) => write.ref)
  : [];
console.log(JSON.stringify({ moved, unresolved }));
process.exit(0);
