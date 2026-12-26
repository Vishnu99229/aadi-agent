// Run only with scripts/fixtures/test.env, the in-memory DB and fake API calls.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Api } from "grammy";
import type { Update } from "grammy/types";
import { bot } from "../src/bot.ts";
import { config } from "../src/config.ts";
import { db, linkTelegramMessageParticipants, listMemories } from "../src/db.ts";
import { ExecutionBudget, executionBudget } from "../src/execution_budget.ts";
import { acquire, currentPriority, governorSnapshot, setGovernorLimitsForTests } from "../src/governor.ts";
import { externalWritesOpen, inFlightExternalWrites, trackExternalWrite } from "../src/lifecycle.ts";
import { setCompleteForTests, setRouteModelCompleteForTests } from "../src/llm.ts";
import { clearRoleModel, JOB, setRoleModel } from "../src/model_settings.ts";
import { activeJobWork, everyMs } from "../src/scheduler.ts";
import { availableCapacity, inboxCapacity, persistUpdates, recoverInbox, takeUpdate } from "../src/telegram_inbox.ts";
import { postScheduledNotice } from "../src/telegram_notice.ts";
import { TelegramRuntime } from "../src/telegram_runtime.ts";
import { transport } from "../src/telegram_transport.ts";
import { requestStop } from "../src/turn_stop.ts";
import { progress } from "../src/runtime_progress.ts";
import { modelReply } from "./fakes.ts";

assert.equal(process.env.AADI_DB_PATH, ":memory:");
const keepAlive = setInterval(() => {}, 1000);
const owner = config.ownerTelegramId;
function update(id: number, text = "Hello"): Update {
  return { update_id: id, message: { message_id: id, date: 1,
    chat: { type: "private", id: owner, first_name: "Owner" },
    from: { id: owner, first_name: "Owner", is_bot: false }, text,
    entities: text === "/build" ? [{type:"bot_command", offset:0,length:6}] : undefined } };
}
const count = (table: string) => (db.prepare('SELECT count(*) n FROM '+table).get() as { n:number }).n;
const rows = () => db.prepare("SELECT update_id,state,delivery FROM telegram_inbox ORDER BY seq").all() as {update_id:number;state:string;delivery:string}[];
async function until(predicate: () => boolean, timeout=8000) {
  const end=Date.now()+timeout;
  while (!predicate()) { assert(Date.now()<end, "condition timed out: "+JSON.stringify(rows())); await sleep(5); }
}
function deferred<T>() {
  let resolve!: (value:T)=>void;
  const promise=new Promise<T>(r=>resolve=r);
  return {promise,resolve};
}
async function test() {
  // Force the second insert to fail, then verify the first and capacity were rolled back.
  db.exec("CREATE TEMP TRIGGER rejected BEFORE INSERT ON telegram_inbox WHEN NEW.update_id=2 BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.throws(()=>persistUpdates.immediate([update(1),update(2)],owner));
  assert.equal(rows().length,0);
  db.exec("DROP TRIGGER rejected");
  assert.throws(()=>persistUpdates.immediate(Array.from({length:inboxCapacity+1},(_,i)=>update(i+1)),owner));
  assert.equal(availableCapacity(),inboxCapacity);
  const callback={update_id:12,callback_query:{id:"one-tap",from:{id:owner},data:"meet:skip:1"}} as Update;
  persistUpdates.immediate([update(10),callback,{...callback,update_id:13}],owner);
  assert.equal(rows().length,2);
  assert.equal(takeUpdate()?.update_id,10);
  recoverInbox();
  assert.equal(rows()[0].state,"uncertain");
  assert.equal(takeUpdate()?.update_id,12);
  recoverInbox();
  db.exec("UPDATE telegram_inbox SET received=received-360000");
  persistUpdates.immediate([update(10),callback],owner);
  assert.equal(takeUpdate(),undefined);
  console.log("PASS atomic intake, backpressure, replay after six minutes, callback identity and quarantine");

  setGovernorLimitsForTests({providerConcurrency:1,tools:1});
  for(const pool of ["model:test","tools"] as const){
    const slot=await acquire(pool);
    const budget=new ExecutionBudget(20);
    try { await assert.rejects(budget.run(()=>acquire(pool)),/deadline/); }
    finally {budget.close();}
    const state=governorSnapshot().pools.find(p=>p.name===pool)!;
    assert.deepEqual([state.active,state.queued],[1,0]);
    slot.release();
  }
  setGovernorLimitsForTests(undefined);
  const budget=new ExecutionBudget(20), provider=deferred<string>();
  const admitted=budget.run(()=>trackExternalWrite({kind:"fixture",target:"fixture"},()=>provider.promise));
  await sleep(40);
  let writes=0;
  await assert.rejects(budget.run(()=>trackExternalWrite({kind:"fixture",target:"fixture"},async()=>++writes)));
  assert.equal(writes,0); assert.equal(inFlightExternalWrites(),1);
  provider.resolve("confirmed"); assert.equal(await admitted,"confirmed"); assert.equal(inFlightExternalWrites(),0);budget.close();
  const held=deferred<void>();let starts=0;
  const job=everyMs("fixture-overlap",25,async()=>{starts++;await held.promise;},{runImmediately:true,jobTimeoutMs:10});
  await sleep(100);assert.equal(starts,1);assert(job.stats.overlaps>0);job.stop();held.resolve();await sleep(10);
  console.log("PASS expired provider/tool waiters, fenced writes, late settlement and scheduler ownership");

  let attempts=0;
  await assert.rejects(postScheduledNotice("uncertain",async()=>{attempts++;throw Error("lost ack");}));
  assert.equal(await postScheduledNotice("uncertain",async()=>{attempts++;return {message_id:2};}),undefined);
  assert.equal(attempts,1);
  for(const phase of ["fetch","body"]) {
    const never=()=>new Promise<never>(()=>{});
    const api=new Api("fixture",{timeoutSeconds:0.025,fetch: async()=> phase==="fetch"?never():{json:never} as never});
    await assert.rejects(api.getUpdates({timeout:1}));
  }
  console.log("PASS uncertain scheduled delivery suppressed and grammY hung fetch/body bounded");

  const model=deferred<ReturnType<typeof modelReply>>();let calls=0;
  let meetingInputs="";const allSent:string[]=[];
  setCompleteForTests(async params=>{
    if(!params.tools.length)return modelReply({text:'{"facts":[]}'});
    calls++;
    if(calls===1)return model.promise;
    if(params.toolChoice==="none")return modelReply({text:"Stopped there."});
    meetingInputs=JSON.stringify(params);
    return modelReply({text:calls===3?"Acknowledgement loss fixture.":"Another answer."});
  });
  const quoted=update(24,"Draft a reminder email for them");
  linkTelegramMessageParticipants(90,"event","fixture",[{email:"founders@example.org",name:"Founders"}]);
  quoted.message!.reply_to_message={...update(90,"Meeting with founders").message!,from:{id:999,is_bot:true,first_name:"Aadi"}};
  const initial=[update(20,"Tell me something interesting"), update(21), update(22,"/build"),quoted,update(25,"Thanks"),update(26,"/build")];
  const later = deferred<Update[]>();
  let polls=0, offsetSeen=false;
  bot.api.config.use(async (_prev,method,payload,signal)=>{
    if(method==="getMe")return {ok:true,result:{id:999,is_bot:true,first_name:"Aadi",username:"fake_bot"}} as never;
    if(method==="getUpdates"){
      polls++;
      if(polls===1)throw Error("offline");
      if(polls===2)return {ok:false,error_code:429,description:"limited",parameters:{retry_after:1}} as never;
      if(polls===3)return {ok:true,result:initial} as never;
      if (polls === 4) {
        assert.equal((payload as {offset:number}).offset,27);
        assert.equal(rows().filter(r=>r.update_id>=20).length,6);
        offsetSeen=true;
        return { ok: true, result: await later.promise } as never;
      }
      return new Promise<never>((_,reject)=>signal!.addEventListener("abort",()=>reject(Error("stop"))));
    }
    if(method==="setMessageReaction" && (payload as {message_id:number}).message_id===25) return new Promise<never>(()=>{});
    if(method==="sendMessage"){
      const text=(payload as {text:string}).text;
      allSent.push(text);
      if(text==="Acknowledgement loss fixture.")return new Promise<never>(()=>{});
      return {ok:true,result:{message_id:100+allSent.length,date:1,chat:{id:owner,type:"private"},text}} as never;
    }
    return {ok:true,result:true} as never;
  });
  // Install above the mock exactly as on a per-update grammY Api object.
  bot.api.config.use(transport);
  let recycled=0;
  const runtime=new TelegramRuntime(bot,owner,()=>{recycled++;runtime.stop();});
  const run=runtime.start(async()=>{});
  try {
    await until(()=>offsetSeen && calls===1);
    // No clock ends the turn whose model never answers. His Stop does, and it still gets a reply.
    await sleep(400);
    assert.equal(rows().find(r=>r.update_id===20)?.state,"running");
    const stuck=db.prepare("SELECT turn_id FROM telegram_inbox WHERE update_id=20").get() as {turn_id:number};
    assert(requestStop(stuck.turn_id));
    await until(()=>allSent.includes("Stopped there."));
    await until(()=>rows().some(r=>r.update_id===24 && r.delivery==="delivered"));
    await until(()=>rows().some(r=>r.update_id===26 && r.state==="completed"));
    assert.equal(recycled,0);
    assert.equal(rows().find(r=>r.update_id===21)?.delivery,"uncertain");
    assert.equal(rows().find(r=>r.update_id===22)?.state,"completed");
    assert.equal(allSent.filter(s=>s==="Acknowledgement loss fixture.").length,1);
    assert(meetingInputs.includes("founders@example.org"));assert(meetingInputs.includes("Draft a reminder email for them"));
    const reminders=count("reminders");
    model.resolve(modelReply({tools:[{name:"set_reminder",input:{}}]}));await sleep(50);
    assert.equal(count("reminders"),reminders);
    assert.equal(calls,4);
    assert(progress.deliveredAt>0);
    await testMemoryAutosave(later);
  } finally {
    runtime.stop();later.resolve([]);await run;await Promise.all(runtime.work());
    await Promise.allSettled(activeJobWork());
    clearRoleModel(JOB.memoryAutosave, "test");
    setRouteModelCompleteForTests(undefined);
  }
  console.log("PASS repeated polling failures, 429, offset after commit, a hung model ended by Stop, greeting, slash command, lost reply acknowledgement, grounded meeting and graceful stop");
}

async function testMemoryAutosave(later: ReturnType<typeof deferred<Update[]>>) {
  const atlas = "The Atlas pilot starts with three branches.";
  const cedar = "The Cedar pilot opens in March.";
  const atlasResult = deferred<ReturnType<typeof modelReply>>();
  const cedarResult = deferred<ReturnType<typeof modelReply>>();
  const fact = (content: string) => modelReply({ text: JSON.stringify({ facts: [
    { content, category: "plan", tag: "work", action: "new", event_date: null, update_of_id: null },
  ] }) });
  const saved = (content: string) => listMemories().some(row => row.content === content && row.source === "auto");
  let atlasBudget: ExecutionBudget | undefined;
  let cedarBudget: ExecutionBudget | undefined;
  let hasWriteAuthority = false;
  let priority = "";
  setRoleModel(JOB.memoryAutosave, "anthropic", "test-model-b", "test");
  setCompleteForTests(undefined);
  setRouteModelCompleteForTests(async (_spec, params) => {
    if (params.task !== "memory_extraction") {
      return modelReply({ text: params.tools.length ? "Thanks for the update." : '{"facts":[]}' });
    }
    hasWriteAuthority ||= externalWritesOpen();
    priority = currentPriority();
    const input = params.messages[0]?.content;
    assert(typeof input === "string");
    const { message } = JSON.parse(input) as { message: string };
    if (message === atlas) {
      atlasBudget = executionBudget();
      return atlasResult.promise;
    }
    assert.equal(message, cedar);
    cedarBudget = executionBudget();
    return cedarResult.promise;
  });
  try {
    later.resolve([update(27, atlas), update(28, cedar)]);
    await until(() => !!atlasBudget && rows().some(row => row.update_id === 27 && row.state === "completed"));
    assert.equal(atlasBudget!.controller.signal.aborted, false, "finishing the update must leave autosave running");
    assert(activeJobWork().length > 0, "shutdown can observe outstanding memory work");
    assert.equal(saved(atlas), false, "the model has not responded yet");
    assert.equal(priority, "background");
    atlasResult.resolve(fact(atlas));
    await until(() => saved(atlas));

    await until(() => !!cedarBudget && rows().some(row => row.update_id === 28 && row.state === "completed"));
    assert.equal(hasWriteAuthority, false, "autosave has no external write authority");
    cedarBudget!.expire();
    await until(() => activeJobWork().length === 0);
    const providerActive = () => governorSnapshot().pools.find(pool => pool.name === "model:anthropic")?.active;
    assert.equal(providerActive(), 1, "the expired request still owns the provider slot");
    cedarResult.resolve(fact(cedar));
    await until(() => providerActive() === 0);
    assert.equal(saved(cedar), false, "a late provider result must not write memory");
  } finally {
    atlasResult.resolve(modelReply({ text: '{"facts":[]}' }));
    cedarResult.resolve(modelReply({ text: '{"facts":[]}' }));
  }
  console.log("PASS tracked post-turn memory capture, expired extraction fencing and provider ownership");
}
try { await test(); } finally { clearInterval(keepAlive); }
