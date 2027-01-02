import { config as loadDotenv } from "dotenv";
import { dataPath } from "./paths.js";
import { CUSTOMER } from "./profile.js";

// .env lives in the data folder (AADI_DATA_DIR), never in a release. An explicit
// DOTENV_PATH / DOTENV_CONFIG_PATH (the tests' fixture) still wins, as it did with
// dotenv/config, and the load stays quiet unless asked.
const explicit = (process.env.DOTENV_PATH ?? process.env.DOTENV_CONFIG_PATH)?.trim();
const quietSetting = (process.env.DOTENV_QUIET ?? process.env.DOTENV_CONFIG_QUIET)?.trim().toLowerCase();
const quiet = quietSetting === undefined ? true : !["false", "0", "no", "off", ""].includes(quietSetting);

/** What a customer's Aadi may take from whatever started it: the system's own variables and where
 *  its data is. Every other setting comes from that customer's .env, so a key or an address left in
 *  the environment of a shell, a supervisor or another Aadi never reaches it. */
const FROM_OUTSIDE = /^(?:PATH|HOME|USER|LOGNAME|SHELL|PWD|LANG|LC_[A-Z]+|TZ|TMPDIR|TERM|NODE_[A-Z_]+|SSL_CERT_(?:FILE|DIR)|AADI_(?:CUSTOMER_ID|DATA_DIR|DB_PATH|HOME|SUPERVISED_HEALTH))$/;

if (CUSTOMER === undefined) {
  loadDotenv({ path: explicit || dataPath(".env"), quiet });
  // By now the owner's profile is in place, so it is too late to be a customer.
  if (process.env.AADI_CUSTOMER_ID !== undefined) {
    throw new Error("AADI_CUSTOMER_ID must be set by what starts Aadi, not in .env. Aadi did not start.");
  }
} else {
  for (const name of Object.keys(process.env)) {
    if (!FROM_OUTSIDE.test(name)) delete process.env[name];
  }
  loadDotenv({ path: dataPath(".env"), quiet });
}
