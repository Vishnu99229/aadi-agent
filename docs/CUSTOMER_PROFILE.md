# Whose Aadi it is

One process of Aadi works for one person. Who that is stands in one file, `profile.json` in its data folder
(`AADI_DATA_DIR`), read once at the start by `src/profile.ts`. The code, the prompts and the releases name nobody.

## Two kinds

- **A customer's Aadi** is started with `AADI_CUSTOMER_ID`. Its profile carries the same `customerId`.
- **The owner's own Aadi** is started without one. Its profile has an `ownerOnly` part instead.

There is no default. Aadi does not start when:

- the profile is missing, can't be read, lacks a field it needs or has one it doesn't know;
- the profile is another customer's, or a customer's while `AADI_CUSTOMER_ID` is not set;
- `AADI_CUSTOMER_ID` is empty or malformed, or stands only in `.env`;
- a customer's data folder is not given, or is inside the code folder;
- the database belongs to somebody else (`src/db_owner.ts`). A customer's new database gets their id at the first
  start. The owner's has none and is never written to for this.

## What a customer's Aadi can't get from outside

- **Settings and keys.** Everything in the environment it was started with is dropped, except the system's own
  variables and the paths of its data. Every setting comes from the `.env` in its own data folder.
- **The owner's integrations.** Builds and their repository, the CRM, calls to leads, calls to Aadi, the A2A server, other
  A2A agents and the local model stay off, whatever its `.env` says.
- **Follow-up sequences** stay off without a company domain, a legal name and a postal address: they need the
  first to tell colleagues from prospects and the other two for the footer.

## What is different in a customer's Aadi

All of it is in `src/customer_mode.ts` and, for booking, `askBeforeBooking` in `src/config.ts`.

- **Nothing is booked or offered by itself.** Meeting requests come as a card. When a time is settled, Aadi asks, and
  the tap on "Book it" sends the calendar invite and no other email. `AUTO_BOOK=true` in the customer's `.env`
  chooses automatic booking, as the owner's Aadi has it. `.env.example` is the owner's and has it on: never make a
  customer's `.env` from it.
- **A meeting asked for in the chat leaves a card too**, as an email does. The event, its Meet link and the invite come
  with the tap on "Create Event". A guest is added to an existing event only when the customer named them or confirmed
  them as a contact. `SEND_ON_COMMAND_ENABLED=true` chooses sending and booking on their word alone, without a card;
  then the same check of who was named applies. Moving, changing or deleting an event they have needs no card.
- **Follow-up sequences** are off until `SEQUENCES_ENABLED=true`, and need what is listed above.
- **One Google account**, the work one (`google-token-work.json`). A token for a second one is never opened, and no
  tool or instruction speaks of two mailboxes. Tasks and the like keep their work and personal tags.
- **Not there:** the Build Agent and its tools, model settings, model recommendations, agent and cost reports, and
  the providers' state in the health report. A tap on such a button is refused.
- **Jobs run up to five minutes after their time**, by an amount fixed per customer and job, so that many customers
  on one server don't all ask Google and the models at once. Jobs that run each minute stay within their minute.

## Fields

Required: `name`, `fullName`, `pronouns` (`he`, `she`, `they`), `timeZone` (only `Asia/Kolkata` so far),
`emails.work`, `company.name`, and `customerId` for a customer.

Optional:

- `location`, `about` (lines Aadi should know), `languages`;
- `emails.personal`, `emails.other`;
- `company.role`, `company.domain` (never a mail service anybody can use), `company.legalName`, `company.address`;
- `partnerDomains`: nobody there gets an automatic email;
- `meetingNote`: what "call" and the like also mean in their business;
- `sales.intro`, `sales.products`, `sales.positioning` (lines); without them a general text built from the company;
- `examples.client`, `examples.factSection`: names used in examples.

A customer's sales facts are `sales_facts.md` in the same folder.

`scripts/fixtures/profile.json` shows the form with made-up details; the tests use it. To run Aadi or a script from a
checkout, put a `profile.json` beside its `.env`. Git ignores it there.

## Two things never to change for a database in use

`ownerOnly.recordName` and `ownerOnly.notesKey` are written into stored messages and notes and looked for there again.
For customers both are fixed in the code, so their name can change.

## For code and prompts

- Code: import `OWNER_NAME`, `COMPANY` and the others from `src/profile.ts`.
- Prompts: `{{name}}`, `{{company}}` and the others in `fillPrompt`. An unknown one fails the prompt.
- `npm run check:owner-text` finds names that got back into `src/` or `prompts/`. It reads files only.
