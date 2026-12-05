// These fixtures script the model decision. They verify what the model sees,
// the selected tool's original authorization context and the excluded effects.
import assert from "node:assert/strict";
import { bot } from "../src/bot.ts";
import { config } from "../src/config.ts";
import { db, createPendingAction, linkTelegramMessageParticipants } from "../src/db.ts";
import { setCompleteForTests } from "../src/llm.ts";
import { setToolInterceptorForTests } from "../src/agents/dispatch.ts";
import { setPendingMeetingWrapUp } from "../src/meetings.ts";
import { modelReply } from "./fakes.ts";
import type { Update } from "grammy/types";

assert.equal(process.env.AADI_DB_PATH,":memory:");
assert(config.sendOnCommandEnabled);
const owner=config.ownerTelegramId;
const botInfo={id:999,is_bot:true as const,first_name:"Aadi",username:"fake_bot"};
const calls:string[]=[];
let verb="", toolInput:Record<string,unknown>={}, invoked=false, observed="", sawOwn=false, index=1;
bot.api.config.use(async (_prev,method,payload)=>{
  if(method==="getMe")return {ok:true,result:botInfo} as never;
  if(method==="sendMessage")return {ok:true,result:{message_id:++index,date:1,chat:{id:owner,type:"private"},text:(payload as {text:string}).text}} as never;
  return {ok:true,result:true} as never;
});
await bot.init();
setToolInterceptorForTests((call,turn)=>{
  assert.deepEqual(call.input,toolInput);
  calls.push(call.name);
  sawOwn=Boolean(turn.ownTurn && turn.confirmation);
  return "Fixture operation recorded.";
});
setCompleteForTests(async p=>{
  if(!p.tools.length)return modelReply({text:'{"facts":[]}'});
  if(!invoked){
    observed=JSON.stringify(p);invoked=true;
    if(verb)return modelReply({tools:[{name:verb,input:toolInput}]});
  }
  return modelReply({text:"Fixture answer."});
});
const quote=80;
const people=[{name:"Founders",email:"founders@example.org"},{name:"Guest",email:"guest@example.org"}];
linkTelegramMessageParticipants(quote,"event","meeting-fixture",people);
createPendingAction("unrelated-draft",null,"work");
setPendingMeetingWrapUp({briefId:100,title:"Other meeting",attendeeLine:"Other guests"});
function message(text:string,from:number,forwarded:boolean): Update {
  const id=++index+100;
  const chat={id:owner,type:"private" as const,first_name:"Owner"};
  return {update_id:id,message:{message_id:id,chat,from:{id:from,is_bot:false,first_name:"Owner"},date:1,text,
    ...(forwarded?{forward_origin:{type:"hidden_user" as const,sender_user_name:"Fixture",date:1}}:{}),
    reply_to_message:{message_id:quote,chat,date:1,from:botInfo,text:"Meeting notification"}}};
}
const fixtures=[
  ["Send a reminder to founders@example.org","send_email",{to:["founders@example.org"],instruction:"meeting reminder"}],
  ["Remind me to email founders@example.org","set_reminder",{text:"Email the founders",tag:"work",remind_at:"2027-01-05T10:00:00+05:30"}],
  ["Draft a reminder email for them","draft_new_email",{to:"founders@example.org, guest@example.org",subject:"Meeting reminder",body:"Meeting reminder"}],
  ["Send them a meeting reminder tomorrow","send_email",{to:["founders@example.org","guest@example.org"],instruction:"meeting reminder",send_on:"2027-01-05"}],
  ["Can you remind the right one?","",{}],
] as const;
for(const [text,name,input] of fixtures) {
  invoked=false;observed="";sawOwn=false;calls.length=0;verb=name;toolInput=input;
  await bot.handleUpdate(message(text,owner,false));
  assert(observed.includes("Calendar participants for that specific meeting"));
  assert(observed.includes("guest@example.org"));assert(observed.includes(text));
  assert.deepEqual(calls,name?[name]:[],text);
  if(name)assert(sawOwn);
}
invoked=false;calls.length=0;
await bot.handleUpdate(message("Send the reminder",owner+1,false));
assert(!invoked);assert.deepEqual(calls,[]);
verb="send_email";invoked=false;
await bot.handleUpdate(message("Send the reminder",owner,true));
assert(!calls.includes("send_email"));
assert.equal((db.prepare("SELECT status FROM pending_actions WHERE draft_id='unrelated-draft'").get() as {status:string}).status,"pending");
console.log("PASS five semantic action fixtures, meeting context, unrelated draft, owner-only and forwarded authority");
