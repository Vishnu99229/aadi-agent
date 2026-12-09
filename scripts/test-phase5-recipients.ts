/**
 * Phase 5 B02 (audit F18): his own recent answer to "Which Hardik?" settles the same
 * question for the same name, for the hour it is kept, in every tier. It never stands for
 * a different name, never outlives its hour, and never becomes a permanent identity.
 * Counting fakes; no Gmail or Telegram reaches the network.
 */
import { check, finish, OWNER } from "./phase5_harness.ts";
import { recordOwnerTypedEmailAddresses } from "../src/email_references.ts";
import { rememberContactChoice } from "../src/contacts.ts";
import { nameKey } from "../src/contact_logic.ts";
import { db, upsertCanonicalContact } from "../src/db.ts";
import { resolvePersonFromFacts, type FactMatch } from "../src/recipient_facts.ts";

const SHAH = "hardik.shah@pinnacle.example";
const MEHTA = "hardik.mehta@northwind.example";
const show = (match: FactMatch) => match.kind === "one" ? `one ${match.mailbox.email}` : match.kind === "many" ? `many ${match.options.map((option) => option.email).join(",")}` : `none ${match.reason}`;
const context = (ownerText: string, chatId = OWNER) => ({ chatId, messageId: 1, ownerText });

for (const [name, email] of [["Hardik Shah", SHAH], ["Hardik Mehta", MEHTA]] as const) {
  upsertCanonicalContact({
    nameKey: nameKey(name),
    displayName: name,
    emailsJson: JSON.stringify([email]),
    aliasesJson: "[]",
    sourcesJson: JSON.stringify(["known"]),
    confirmed: true,
    updatedAt: new Date().toISOString(),
  });
}

console.log("- B02: saved contacts");
{
  const before = await resolvePersonFromFacts("Hardik", context("Email Hardik about the pricing."));
  check(before.kind === "many", `two Hardiks and no answer from him yet: he is asked (${show(before)})`);
  // His answer to "Which Hardik?": what the contact question records for this name.
  rememberContactChoice("Hardik", { name: "Hardik Shah", emails: [SHAH], sources: ["known"] });
  const after = await resolvePersonFromFacts("Hardik", context("Send Hardik the revised deck too."));
  check(after.kind === "one" && after.mailbox.email === SHAH, `his answer settles "Hardik" (${show(after)})`);
  const other = await resolvePersonFromFacts("Hardik Mehta", context("Email Hardik Mehta about the renewal."));
  check(other.kind === "one" && other.mailbox.email === MEHTA, `a different name is not his earlier answer (${show(other)})`);
  db.prepare("UPDATE contact_choices SET chosen_at = ? WHERE name_key = ?").run(new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), nameKey("Hardik"));
  const expired = await resolvePersonFromFacts("Hardik", context("Email Hardik."));
  check(expired.kind === "many", `after its hour the answer is not reused: asked again (${show(expired)})`);
}

console.log("- B02: people in this conversation");
{
  const chat = OWNER;
  // The addresses he typed (address syntax, not wording) join this conversation's people.
  recordOwnerTypedEmailAddresses(chat, `Their addresses are ${SHAH} and ${MEHTA}.`);
  const before = await resolvePersonFromFacts("Hardik", context("Reply to Hardik.", chat));
  check(before.kind === "many", `both are in the conversation: asked (${show(before)})`);
  rememberContactChoice("Hardik", { name: "Hardik Mehta", emails: [MEHTA], sources: ["known"] });
  const after = await resolvePersonFromFacts("Hardik", context("Reply to Hardik.", chat));
  check(after.kind === "one" && after.mailbox.email === MEHTA, `his answer settles it in the conversation tier too (${show(after)})`);
}

finish("test-phase5-recipients");
