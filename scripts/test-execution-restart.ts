// Each fixture process opens the same throwaway file with the release's actual
// migrations. An exit at a named boundary models loss of process-local memory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

if (!process.argv[2]) {
  const dir = mkdtempSync(join(tmpdir(), "aadi-b07-crash-"));
  try {
    const file = join(dir, "state.db");
    // A release-1 database with an already consumed identity. Opening it must
    // preserve that claim and leave it ineligible for historical reconstruction.
    const legacy = new Database(file);
    legacy.exec("PRAGMA user_version=1; CREATE TABLE processed_messages(chat_id INTEGER,message_id INTEGER,processed_at TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(chat_id,message_id)); INSERT INTO processed_messages(chat_id,message_id) VALUES(1,99)");
    legacy.close();
    for (const step of ["persist","execute","settle","review"]) {
      const child = spawnSync(process.execPath, ["--import","tsx",process.argv[1],step],{
        timeout: 60000,
        env:{...process.env,AADI_DATA_DIR:dir,AADI_DB_PATH:file,DOTENV_CONFIG_PATH:"scripts/fixtures/test.env"},encoding:"utf8",
      });
      assert.ifError(child.error);
      assert.equal(child.status,step==="review"?0:42,child.stderr+child.stdout);
    }
    console.log("PASS real database upgrade and restart at receipt, external acceptance, pre-acknowledgement and interrupted response delivery");
  } finally { rmSync(dir,{recursive:true,force:true}); }
} else {
  const { db, claimCommandSend, reconcileCommandClaims, databaseSchemaVersion, assertSchemaSupported, claimTelegramMessage }=await import("../src/db.ts");
  const inbox=await import("../src/telegram_inbox.ts");
  const u={update_id:1,message:{message_id:101,from:{id:1},chat:{id:1},text:"fixture"}} as never;
  const second={update_id:2,callback_query:{id:"tap",from:{id:1}}} as never;
  const claim={key:"b07:fixture",account:"work",threadId:null};
  inbox.recoverInbox();
  switch (process.argv[2]) {
    case "persist":
      assert.equal(databaseSchemaVersion(),2);
      assert.throws(()=>assertSchemaSupported(db,{schemaVersion:1,supportsSchemaVersions:[0,1]}));
      assert.equal(claimTelegramMessage(1,99),false);
      inbox.persistUpdates.immediate([u,second],1);
      break;
    case "execute":
      inbox.persistUpdates.immediate([u,second],1); // Telegram never saw the new offset
      assert.equal(inbox.takeUpdate()?.update_id,1);
      assert(claimCommandSend(claim));
      db.exec("CREATE TABLE mock_remote(receipt INTEGER);INSERT INTO mock_remote VALUES(1)");
      break;
    case "settle": {
      assert.equal(reconcileCommandClaims("startup")[0].status,"unconfirmed");
      assert.equal(claimCommandSend(claim),false);
      const row=inbox.takeUpdate()!;
      assert.equal(row.update_id,2);
      inbox.inUpdate(row,()=>inbox.queueReply(1,"reply",0,Date.now()));
      inbox.finishUpdate(row.seq,"completed");
      assert.equal(inbox.takeReply()?.seq,row.seq);
      break;
    }
    case "review":
      inbox.persistUpdates.immediate([u,second],1);
      assert.equal(inbox.takeUpdate(),undefined);assert.equal(inbox.takeReply(),undefined);
      assert.deepEqual(db.prepare("SELECT state,delivery FROM telegram_inbox ORDER BY seq").all(),[
        {state:"uncertain",delivery:"none"},{state:"completed",delivery:"uncertain"},
      ]);
      assert.equal((db.prepare("SELECT count(*) n FROM mock_remote").get() as {n:number}).n,1);
      assert.equal(claimCommandSend(claim),false);
      break;
    default: throw Error("Unknown test boundary");
  }
  process.exit(process.argv[2]==="review"?0:42);
}
