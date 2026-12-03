import { config as loadDotenv } from "dotenv";
import { dataPath } from "./paths.js";

// .env lives in the data folder (AADI_DATA_DIR), never in a release. An explicit
// DOTENV_PATH / DOTENV_CONFIG_PATH (the tests' fixture) still wins, as it did with
// dotenv/config, and the load stays quiet unless asked.
const explicit = (process.env.DOTENV_PATH ?? process.env.DOTENV_CONFIG_PATH)?.trim();
const quietSetting = (process.env.DOTENV_QUIET ?? process.env.DOTENV_CONFIG_QUIET)?.trim().toLowerCase();
const quiet = quietSetting === undefined ? true : !["false", "0", "no", "off", ""].includes(quietSetting);

loadDotenv({ path: explicit || dataPath(".env"), quiet });
