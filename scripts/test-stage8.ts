import "dotenv/config";

function ensureTestEnv(): void {
  process.env.LLM_PROVIDER ??= "claude";
  process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
  process.env.OWNER_TELEGRAM_ID ??= "1";
  process.env.CLAUDE_MODEL ??= "test-model-a";
  process.env.ANTHROPIC_API_KEY ??= "test-key";
  process.env.BRIEF_TIME ??= "08:00";
}

ensureTestEnv();

const {
  accountSilence,
  istDate,
  accountMatchesEmail,
  accountMatchesText,
  accountMatchesThread,
  decodeAccount,
  findAccountByName,
  findAccountsInText,
  formatAccountListLine,
  formatAccountStatus,
  suggestedNextStep,
  suggestedUpdateFromWrapUp,
} = await import("../src/account_logic.ts");
const { handler: addAccount } = await import("../src/tools/add_account.ts");
const { handler: updateAccountTool } = await import(
  "../src/tools/update_account.ts"
);
const { handler: listAccounts } = await import("../src/tools/list_accounts.ts");
const { handler: removeAccountTool } = await import(
  "../src/tools/remove_account.ts"
);
const {
  createNote,
  createTask,
  getAccount,
  getAccounts,
} = await import("../src/db.ts");
const { handler: accountStatusTool } = await import("../src/tools/account_status.ts");
const { buildAccountStatus, decodedAccount } = await import("../src/accounts.ts");
const { daysFromNow, fakeMeeting, useFakeWork } = await import("./fake_work.ts");

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

const stamp = Date.now();
const NAME = `Stage8 TestCo ${stamp}`;

async function testCrudAndStaleOrder(): Promise<void> {
  const created = JSON.parse(
    addAccount({
      name: NAME,
      aliases: "TestCo, Priya Test",
      email_domains: "testco-stage8.example",
      stage: "discussion",
    }),
  ) as { id: number };
  const older = JSON.parse(
    addAccount({
      name: `${NAME} Older`,
      email_domains: "older-stage8.example",
    }),
  ) as { id: number };
  useFakeWork({
    mail: [
      { id: "old", from: "a@older-stage8.example", subject: "Intro", at: daysFromNow(-300) },
      { id: "new", from: "me@epicode.in", to: "a@testco-stage8.example", subject: "Quote", at: daysFromNow(-4) },
    ],
  });
  const listed = await listAccounts({});
  const olderLine = listed.indexOf(`#${older.id}`);
  const newerLine = listed.indexOf(`#${created.id}`);
  assert(olderLine >= 0 && newerLine >= 0, "both accounts listed");
  assert(olderLine < newerLine, "most stale first");
  const before = getAccount(created.id)!;
  assert(before.stage === "discussion", "stage stored");
  const unchanged = getAccount(created.id)!;
  assert(unchanged.stage === "discussion", "stage not silently changed");
  const updated = JSON.parse(
    updateAccountTool({
      id: created.id,
      stage: "proposal",
      next_step: "Send revised quote",
      waiting_on: "me",
    }),
  ) as { updated: boolean; stage: string };
  assert(updated.updated && updated.stage === "proposal", "update only when asked");
  const removed = JSON.parse(removeAccountTool({ id: older.id })) as {
    removed: boolean;
  };
  assert(removed.removed, "remove_account works");
}

function testMatchingAndStatus(): void {
  const row = getAccount(
    (
      JSON.parse(
        addAccount({
          name: `${NAME} Match`,
          aliases: "Vinfer Test",
          email_domains: "slic-stage8.example",
        }),
      ) as { id: number }
    ).id,
  )!;
  const account = decodeAccount(row);
  assert(
    accountMatchesEmail(account, "kyc@slic-stage8.example"),
    "match email domain",
  );
  assert(
    !accountMatchesEmail(account, "other@unrelated.com"),
    "reject other domain",
  );
  assert(
    accountMatchesText(account, "Call notes with Vinfer Test on KYC"),
    "match alias in notes",
  );
  const found = findAccountsInText(
    [account],
    "Wrap up: SLIC KYC with Vinfer Test",
  );
  assert(found.length === 1, "find account in wrap-up text");
  createTask("Send SLIC KYC deck to Vinfer Test", "work", null);
  createNote(
    "SLIC KYC working session",
    "Vinfer Test",
    "work",
    "They will share the API spec next week.",
    [{ text: "Share API spec", owner: "other", owner_email: null, tag: "work", due_at: null }],
  );
  const interactions = [
    {
      kind: "note" as const,
      date: "2026-10-12",
      dateMs: Date.parse("2026-10-12T10:00:00+05:30"),
      text: "SLIC KYC working session",
    },
    {
      kind: "email received" as const,
      date: "2026-10-10",
      dateMs: Date.parse("2026-10-10T10:00:00+05:30"),
      text: "KYC timeline",
    },
  ];
  const openItems = [
    { kind: "sequence" as const, text: "KYC timeline <kyc@slic-stage8.example>, step 2 of 4" },
    { kind: "task" as const, text: "Send SLIC KYC deck to Vinfer Test" },
    { kind: "promised" as const, text: "Share API spec" },
  ];
  const status = formatAccountStatus({
    account: { ...account, stage: "discussion", next_step: "", waiting_on: "nobody" },
    activity: { last: interactions[0], interactions, upcoming: [], unchecked: [] },
    openItems,
  });
  assert(status.includes("Interactions, whole history:"), "has interactions");
  assert(status.includes("KYC timeline"), "email thread line");
  assert(status.includes("sequence:"), "an active sales sequence is an open item");
  assert(status.includes("promised:"), "promised item");
  assert(
    suggestedNextStep({
      account: { ...account, next_step: "" },
      openItems,
      interactions,
    }).startsWith("Automatic follow-ups running: KYC timeline"),
    "suggested next step from an active sequence",
  );
  assert(
    suggestedNextStep({
      account: { ...account, next_step: "" },
      openItems: [],
      interactions: [],
    }).includes("No suggested next step"),
    "do not invent a next step",
  );
  const line = formatAccountListLine(account, undefined, { last: interactions[0], interactions, upcoming: [], unchecked: [] });
  assert(line.includes(account.name) && line.includes("last note 2026-10-12"), "list line");
  assert(!/activity|last /.test(formatAccountListLine(account)), "a line whose activity wasn't read claims none");

  // Silence is only known when every source was read.
  const now = Date.parse("2026-10-20T10:00:00+05:30");
  const silence = (unchecked: string[], quietDays: number, found = interactions) => accountSilence({ last: found[0], interactions: found, upcoming: [], unchecked }, quietDays, now);
  assert(silence([], 5).state === "quiet" && silence([], 9).state === "active", "quiet once the days have passed");
  assert(silence(["work email"], 5).state === "unknown", "an unread source could hold something newer");
  assert(silence(["work calendar"], 9).state === "active", "something recent settles it whatever wasn't read");
  assert(silence([], 5, []).state === "none" && silence(["work email"], 5, []).state === "unknown", "nothing found is not the same as nothing read");
  const lookup = findAccountByName([account], "slic-stage8.example");
  assert(lookup.length === 1, "find by domain");
}

function testWrapUpConfirmIsExplicit(): void {
  const account = decodeAccount(
    getAccount(
      (
        JSON.parse(
          addAccount({
            name: `${NAME} Wrap`,
            aliases: "WrapCo",
            stage: "discussion",
            next_step: "Intro call",
            waiting_on: "nobody",
          }),
        ) as { id: number }
      ).id,
    )!,
  );
  const none = suggestedUpdateFromWrapUp(account, {
    title: "Random chat",
    people: "WrapCo",
    content: "Caught up. No decisions.",
    decisions: [],
    action_items: [],
  });
  assert(none === undefined, "no button when wrap-up has nothing to change");
  const offer = suggestedUpdateFromWrapUp(account, {
    title: "Proposal review",
    people: "WrapCo",
    content: "They asked for a proposal. Vishnu will send it Friday.",
    decisions: ["Move to proposal"],
    action_items: [{ text: "Send proposal Friday", owner: "vishnu" }],
    deal_stage: "proposal",
  });
  assert(offer?.stage === "proposal", "stage from the notes model's deal_stage");
  const worded = suggestedUpdateFromWrapUp(account, {
    title: "We lost the thread",
    people: "WrapCo",
    content: "We lost the earlier thread and won some time. Proposal discussion next week.",
    decisions: [],
    action_items: [],
  });
  assert(worded === undefined, "stage words in the notes never set a stage by themselves");
  const invented = suggestedUpdateFromWrapUp(account, {
    title: "Review",
    people: "WrapCo",
    content: "Caught up.",
    decisions: [],
    action_items: [],
    deal_stage: "closed-ish",
  });
  assert(invented === undefined, "a stage off the list is ignored");
  assert(offer?.next_step === "Send proposal Friday", "next step from action item");
  assert(offer?.waiting_on === "me", "waiting on me");
}

function testPartnerEndClientModel(): void {
  const partner = decodeAccount(
    getAccount(
      (
        JSON.parse(
          addAccount({
            name: `${NAME} Pinnacle`,
            aliases: "Pinnacle",
            email_domains: "pinnacle-stage8.example",
            relationship: "partner",
          }),
        ) as { id: number }
      ).id,
    )!,
  );
  const eternal = decodeAccount(
    getAccount(
      (
        JSON.parse(
          addAccount({
            name: `${NAME} Eternal`,
            aliases: "Eternal, Zomato",
            email_domains: "eternal-stage8.example",
            people: "Ananya Saxena, Girish Rao",
            relationship: "end_client",
            via_partner: `${NAME} Pinnacle`,
          }),
        ) as { id: number }
      ).id,
    )!,
  );
  const prospect = JSON.parse(
    addAccount(
      { name: `${NAME} QA Demo`, relationship: "partner", stage: "Prospect" },
      {
        iteration: 1,
        calledTools: [],
        userText:
          'Add a test sales account called "Aadi QA Demo" with contact qa-prospect@example.com. Set its status to Prospect.',
      } as never,
    ),
  ) as { relationship: string; stage: string; via_partner_id: number | null };
  assert(prospect.relationship === "end_client", "a sales prospect is an end client, not a partner");
  assert(prospect.stage === "Prospect", "a sales prospect is stage Prospect");
  assert(prospect.via_partner_id === null, "a prospect does not require a partner");
  assert(eternal.relationship === "end_client", "eternal is end_client");
  assert(eternal.via_partner_id === partner.id, "eternal linked to pinnacle");
  assert(eternal.people.includes("Ananya Saxena"), "people stored for display");
  assert(
    accountMatchesThread(
      eternal,
      {
        from: "ops@eternal-stage8.example",
        to: "vishnu@epicode.in",
        subject: "Voice panel",
      },
      partner,
    ),
    "end client own domain matches",
  );
  assert(
    accountMatchesThread(
      eternal,
      {
        from: "sales@pinnacle-stage8.example",
        to: "vishnu@epicode.in",
        subject: "Eternal voice panel deal",
      },
      partner,
    ),
    "pinnacle thread with Eternal in the subject matches the end client",
  );
  assert(
    accountMatchesThread(
      eternal,
      {
        from: "sales@pinnacle-stage8.example",
        to: "vishnu@epicode.in",
        subject: "Sandbox",
        body: "Please provision Zomato voice panel access",
      },
      partner,
    ),
    "end client matches name in the body",
  );
  assert(
    !accountMatchesThread(
      eternal,
      {
        from: "Ananya Saxena <ananya.saxena@pinnacle-stage8.example>",
        to: "vishnu@epicode.in",
        subject: "Weekly partner sync",
        body: "Agenda for tomorrow",
      },
      partner,
    ),
    "pinnacle contact does not match the end client",
  );
  assert(
    accountMatchesThread(partner, {
      from: "Ananya Saxena <ananya.saxena@pinnacle-stage8.example>",
      to: "vishnu@epicode.in",
      subject: "Weekly partner sync",
    }),
    "pinnacle domain matches only the partner",
  );
  const partnerStatus = formatAccountStatus({
    account: { ...partner, people: ["Hardik Singh"] },
    activity: { interactions: [], upcoming: [], unchecked: [] },
    openItems: [],
    linkedEndClients: [{ account: eternal, activity: { interactions: [], upcoming: [], unchecked: ["work email"] } }],
  });
  assert(partnerStatus.includes("activity unknown (work email not fully checked)"), "an end client that couldn't be checked says so");
  assert(partnerStatus.includes("People: Hardik Singh"), "people are display-only");
  assert(partnerStatus.includes("Relationship: partner"), "partner label");
  assert(partnerStatus.includes("End clients:"), "lists end clients");
  assert(partnerStatus.includes(eternal.name), "end client name on partner status");
  const eternalStatus = formatAccountStatus({
    account: eternal,
    activity: {
      interactions: [
        {
          kind: "email received",
          date: "2026-10-10",
          dateMs: Date.parse("2026-10-10T10:00:00+05:30"),
          text: "Eternal voice panel deal",
        },
      ],
      upcoming: [],
      unchecked: [],
    },
    openItems: [],
    viaPartnerName: partner.name,
  });
  assert(eternalStatus.includes(`Via partner: ${partner.name}`), "via partner line");
  assert(
    eternalStatus.includes("Eternal voice panel deal"),
    "includes the pinnacle thread",
  );
  const line = formatAccountListLine(eternal, partner.name);
  assert(line.includes("end client via"), "list line shows via partner");
}

async function testLiveActivity(): Promise<void> {
  const { id } = JSON.parse(addAccount({ name: `${NAME} Live`, email_domains: "live-stage8.example" })) as { id: number };
  const status = () => buildAccountStatus(decodedAccount(id)!);
  const saved = JSON.stringify(getAccounts());
  const guest = "ana@live-stage8.example";
  useFakeWork({
    mail: [
      { id: "m1", threadId: "t1", from: guest, subject: "Rollout", at: daysFromNow(-20) },
      { id: "m2", threadId: "t1", from: "me@epicode.in", to: "x@other.example", cc: guest, subject: "Re: Rollout", at: daysFromNow(-9) },
      { id: "m3", from: "me@epicode.in", to: guest, subject: "Unsent idea", at: daysFromNow(-1), draft: true },
    ],
    events: [
      fakeMeeting(daysFromNow(-6), "Rollout review", [guest]),
      fakeMeeting(daysFromNow(-2), "Cancelled sync", [guest], { status: "cancelled" }),
      fakeMeeting(daysFromNow(-2), "Declined by them", [], { attendees: [{ email: guest, responseStatus: "declined" }] }),
      fakeMeeting(daysFromNow(-1), `Prepare for ${NAME} Live`, ["colleague@epicode.in"]),
      fakeMeeting(daysFromNow(3), "Go-live check", [guest]),
    ],
  });
  const read = await status();
  const threads = read.split("whole history:")[1]!;
  assert(threads.indexOf("Rollout review") < threads.indexOf("Re: Rollout"), "meetings and mail together, newest first");
  assert(threads.match(/• email sent/g)?.length === 1 && !threads.includes("email received"), "a thread counts once, by its newest message, a Cc included, with who wrote it");
  assert(!/Cancelled sync|Declined by them|Prepare for|Unsent idea/.test(read), "a cancelled or declined meeting, his own block and a draft are not activity");
  assert(/Meetings ahead:\n• \S+ — Go-live check/.test(read), "the meeting ahead is named");

  // It reads as far as the question needs: every page, every thread, any distance back or ahead.
  const lookalike = (n: number) => ({ id: `x${n}`, from: "news@notlive-stage8.example", subject: `Digest ${n}`, at: daysFromNow(-1 - n) });
  const threadsOf = (count: number, firstDay: number) =>
    Array.from({ length: count }, (_, n) => ({ id: `d${n}`, from: guest, subject: `Topic ${n}.`, at: daysFromNow(-firstDay - n) }));
  useFakeWork({ mail: [...Array.from({ length: 90 }, (_, n) => lookalike(n)), ...threadsOf(1, 900)], pageSize: 20 });
  assert((await status()).includes("Topic 0."), "found behind ninety messages that aren't theirs, on the fifth page, years back");
  useFakeWork({
    mail: threadsOf(60, 1),
    pageSize: 25,
    events: [
      fakeMeeting(daysFromNow(-700), "First meeting", [guest]),
      fakeMeeting(daysFromNow(200), "Yearly review", [guest]),
      fakeMeeting(daysFromNow(-800), "Weekly call", [guest], { id: "weekly", recurrence: ["RRULE:FREQ=WEEKLY"] }),
    ],
    occurrences: {
      weekly: [-14, -7, 7, 14].map((day) =>
        fakeMeeting(daysFromNow(day), "Weekly call", [guest], { id: `weekly_${day}`, ...(day === 7 ? { status: "cancelled" } : {}) })),
    },
  });
  const day = (offset: number) => istDate(daysFromNow(offset));
  const whole = await accountStatusTool({ name: `${NAME} Live` });
  assert(whole.match(/• email received/g)?.length === 60 && whole.includes("First meeting") && whole.includes("Yearly review"), "all of it, not the latest few");
  assert(whole.match(/• meeting \S+ — Weekly call/g)?.length === 2, "a repeating meeting counts for each time it took place");
  assert(whole.includes(`${day(14)} — Weekly call (repeats)`) && !whole.includes(day(7)), "and ahead for the next time it is on");
  const month = await accountStatusTool({ name: `${NAME} Live`, since: day(-30), until: day(-20) });
  assert(month.includes(`Interactions since ${day(-30)} up to ${day(-20)}:`) && month.match(/• email received/g)?.length === 11, "only the period asked about");
  assert(!month.includes("Yearly review") && !month.includes("First meeting"), "and nothing outside it");
  useFakeWork({ mail: threadsOf(1, 400) });
  const quietPeriod = await accountStatusTool({ name: `${NAME} Live`, since: day(-30) });
  assert(quietPeriod.includes("• None\nLast before that: email received") && quietPeriod.includes("Topic 0."), "an empty period still says what came last");
  useFakeWork({ mail: threadsOf(50, 1), pageSize: 25, mailDownFrom: 1 });
  const half = await status();
  assert(half.match(/• email received/g)?.length === 25 && half.includes("Couldn't be fully read just now: work email."), "what was read before a failure is kept, and the rest is said to be missing");

  // Matching that must not miss anyone: an address alias, a subdomain, a name only in an HTML mail.
  const only = async (fields: Parameters<typeof addAccount>[0], mail: Parameters<typeof useFakeWork>[0]) => {
    const made = JSON.parse(addAccount(fields)) as { id: number };
    useFakeWork(mail);
    const text = await buildAccountStatus(decodedAccount(made.id)!);
    assert((JSON.parse(removeAccountTool({ id: made.id })) as { removed: boolean }).removed, "removed again");
    return text;
  };
  const older = { to: "me@epicode.in", at: daysFromNow(-3) };
  assert(
    (await only({ name: `${NAME} Alias`, aliases: "solo.stage8@mail.example" }, { mail: [{ id: "a", from: "Solo <solo.stage8@mail.example>", subject: "Hello", ...older }] })).includes("Hello"),
    "an address alias finds that person's mail",
  );
  assert(
    (await only({ name: `${NAME} Sub`, email_domains: "sub-stage8.example" }, { mail: [{ id: "s", from: "x@mail.sub-stage8.example", subject: "From a subdomain", ...older }] })).includes("From a subdomain"),
    "a subdomain counts as the domain",
  );
  assert(
    (await only(
      { name: "Brightline Foods", relationship: "end_client", via_partner: `${NAME} Live` },
      { mail: [{ id: "h", from: "p@partner.example", subject: "Weekly notes", html: "<p>Plan for <b>Brightline</b>\n Foods</p>", ...older }] },
    )).includes("Weekly notes"),
    "a name found only in an HTML mail, over two lines, counts",
  );

  useFakeWork({ mailDown: true, events: [fakeMeeting(daysFromNow(-30), "Kick-off", [guest])] });
  const partial = await status();
  assert(partial.includes("Kick-off") && partial.includes("Couldn't be fully read just now: work email."), "what was read is given, and what wasn't is named");
  useFakeWork(undefined);
  const none = await status();
  assert(none.includes("None in what could be read") && none.includes("work email and work calendar"), "with Google unreachable it doesn't claim nothing happened");
  assert((await listAccounts({})).includes("activity unknown (work email and work calendar not fully checked)"), "nor does the list");
  assert(JSON.stringify(getAccounts()) === saved, "none of it changed a saved account");
}

await testCrudAndStaleOrder();
testMatchingAndStatus();
await testLiveActivity();
testWrapUpConfirmIsExplicit();
testPartnerEndClientModel();
console.log("Stage 8 checks passed.");
