import { OWNER_NAME } from "./profile.js";
import { OWNER_TOOLS_OFFERED } from "./customer_mode.js";

/** What Aadi says when he asks what it can do (show_panel greeting). No slash commands. */
export const START_GREETING =
  `Hi ${OWNER_NAME}, Aadi here. Just tell me what you need in your own words: email, calendar, reminders, bills, accounts, documents, research${OWNER_TOOLS_OFFERED ? ", builds" : ""}. Ask for the menu, your settings or any report and I'll post it.`;
