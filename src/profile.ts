import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { appRoot } from "./paths.js";

/**
 * Who this Aadi works for. One process serves one person, so the profile is read once, when
 * the process starts, and everything that names them (prompts, signatures, their own
 * addresses, their company) comes from here and never from the code.
 *
 * It is profile.json in the data folder, and never in the repository or a release: the code that
 * customers run holds nobody's details.
 * - AADI_CUSTOMER_ID set: a customer's Aadi. The profile must carry that same id.
 * - Not set: the owner's own Aadi. The profile must have an ownerOnly part and no customer id.
 *
 * Anything missing, unknown or wrong in it stops the start: there is no default that is somebody
 * else (docs/CUSTOMER_PROFILE.md).
 */

export type Pronouns = "he" | "she" | "they";

export interface Profile {
  /** What Aadi calls them. */
  name: string;
  /** As their emails are signed. */
  fullName: string;
  pronouns: Pronouns;
  location: string;
  /** What Aadi should know about them, a line each. */
  about: string[];
  /** Completes "may write or speak in …". */
  languages: string;
  emails: { work: string; personal: string; other: string[] };
  company: {
    name: string;
    role: string;
    /** Their colleagues' mail domain. Empty when they have none of their own. */
    domain: string;
    /** For the footer a sales follow-up must carry. */
    legalName: string;
    address: string;
  };
  partnerDomains: string[];
  /** What "call" and the like also mean in their business, for reading meeting requests. */
  meetingNote: string;
  sales: {
    /** Who they are and what they sell, for telling a sales pitch from other mail. */
    intro: string;
    products: string[];
    /** How a follow-up places the company for each kind of prospect. */
    positioning: string[];
  };
  examples: { client: string; factSection: string };
}

/** What only the owner's own Aadi has. A customer's profile can't set any of it. */
export interface OwnerOnly {
  /** The owner's value in the notes already stored. */
  notesKey: string;
  /** The owner's name in the conversation records already stored. */
  recordName: string;
  /** Under the release folder. */
  salesFactsFile: string;
  repository: { owner: string; name: string };
  localModelUrl: string;
}

export const PROFILE_FILE = "profile.json";
const CUSTOMER_ID = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const NAME = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,&'’()-]*$/u;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
/** The only one the schedulers, reminders and prompts work in so far. */
const TIME_ZONE = "Asia/Kolkata";

/** Mail domains anybody can have: an address there makes nobody a colleague. */
const SHARED_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "yahoo.co.in", "yahoo.in", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "zoho.com", "zohomail.in", "rediffmail.com", "gmx.com",
]);

/** The customer this process is for; undefined for the owner's own Aadi. */
export function customerIdFrom(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.AADI_CUSTOMER_ID;
  if (raw === undefined) return undefined;
  const id = raw.trim();
  // An empty one is a mistake in whatever started this process, never a request to be the owner.
  if (!CUSTOMER_ID.test(id)) {
    throw new Error("AADI_CUSTOMER_ID must be 3 to 40 lowercase letters, digits or hyphens.");
  }
  return id;
}

type Fields = Record<string, unknown>;

/** Reads one object of a profile. What is wrong is named by its field, never by its value. */
class Reader {
  constructor(private readonly value: Fields, private readonly at: string) {}

  static of(value: unknown, at: string, allowed: readonly string[]): Reader {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`${at || "The profile"} must be an object.`);
    }
    const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
    if (unknown.length > 0) throw new Error(`${at || "The profile"} has fields it can't have: ${unknown.join(", ")}.`);
    return new Reader(value as Fields, at);
  }

  private path(key: string): string {
    return this.at ? `${this.at}.${key}` : key;
  }

  object(key: string, allowed: readonly string[]): Reader {
    return Reader.of(this.value[key] ?? {}, this.path(key), allowed);
  }

  /** One line of text. Required unless `fallback` is given. */
  text(key: string, max: number, options: { shape?: RegExp; fallback?: string } = {}): string {
    const raw = this.value[key];
    if (raw === undefined || raw === "") {
      if (options.fallback !== undefined) return options.fallback;
      throw new Error(`${this.path(key)} is missing.`);
    }
    return this.line(raw, this.path(key), max, options.shape);
  }

  lines(key: string, count: number, max: number, options: { shape?: RegExp; blanks?: boolean } = {}): string[] {
    const raw = this.value[key] ?? [];
    if (!Array.isArray(raw) || raw.length > count) throw new Error(`${this.path(key)} must be a list of at most ${count}.`);
    return raw.map((item, index) =>
      item === "" && options.blanks ? "" : this.line(item, `${this.path(key)}[${index}]`, max, options.shape));
  }

  private line(raw: unknown, at: string, max: number, shape?: RegExp): string {
    if (typeof raw !== "string" || raw.trim() === "") throw new Error(`${at} must be text.`);
    const text = raw.trim();
    if (text.length > max) throw new Error(`${at} is longer than ${max} characters.`);
    if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(text)) throw new Error(`${at} must be one line.`);
    if (shape && !shape.test(text)) throw new Error(`${at} isn't in the form it needs.`);
    return text;
  }
}

const PROFILE_FIELDS = [
  "name", "fullName", "pronouns", "timeZone", "location", "about", "languages", "emails", "company",
  "partnerDomains", "meetingNote", "sales", "examples",
] as const;

function readProfile(root: Reader): Profile {
  const pronouns = root.text("pronouns", 4);
  if (pronouns !== "he" && pronouns !== "she" && pronouns !== "they") throw new Error('pronouns must be "he", "she" or "they".');
  if (root.text("timeZone", 40) !== TIME_ZONE) throw new Error(`timeZone must be ${TIME_ZONE}: Aadi doesn't work in others yet.`);
  const name = root.text("name", 40, { shape: NAME });
  const company = root.object("company", ["name", "role", "domain", "legalName", "address"]);
  const companyName = company.text("name", 80, { shape: NAME });
  const role = company.text("role", 80, { fallback: "" });
  const domain = company.text("domain", 120, { shape: DOMAIN, fallback: "" });
  if (SHARED_MAIL_DOMAINS.has(domain)) throw new Error("company.domain is a mail service anybody can use, so it can't tell who their colleagues are.");
  const emails = root.object("emails", ["work", "personal", "other"]);
  const work = emails.text("work", 254, { shape: EMAIL });
  if (domain && !work.endsWith(`@${domain}`)) throw new Error("emails.work isn't at company.domain.");
  const sales = root.object("sales", ["intro", "products", "positioning"]);
  const products = sales.lines("products", 12, 80);
  const examples = root.object("examples", ["client", "factSection"]);
  return {
    name,
    fullName: root.text("fullName", 80, { shape: NAME }),
    pronouns,
    location: root.text("location", 80, { fallback: "" }),
    about: root.lines("about", 12, 400),
    languages: root.text("languages", 120, { fallback: "English" }),
    emails: {
      work,
      personal: emails.text("personal", 254, { shape: EMAIL, fallback: "" }),
      other: emails.lines("other", 10, 254, { shape: EMAIL }),
    },
    company: {
      name: companyName,
      role,
      domain,
      legalName: company.text("legalName", 120, { fallback: "" }),
      address: company.text("address", 200, { fallback: "" }),
    },
    partnerDomains: root.lines("partnerDomains", 50, 120, { shape: DOMAIN }),
    meetingNote: root.text("meetingNote", 400, { fallback: "" }),
    sales: {
      intro: sales.text("intro", 400, {
        fallback: `${name} works at ${companyName}.${products.length > 0 ? ` ${companyName} offers ${joined(products, "and")}.` : ""}`,
      }),
      products,
      positioning: sales.lines("positioning", 60, 400, { blanks: true }),
    },
    examples: {
      client: examples.text("client", 60, { shape: NAME, fallback: "Acme" }),
      factSection: examples.text("factSection", 60, { shape: NAME, fallback: "Pricing" }),
    },
  };
}

function joined(items: readonly string[], word: "and" | "or"): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}`;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    // Not the parser's own message: it quotes the file.
    throw new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "the file isn't there." : "the file can't be read as JSON.");
  }
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface LoadedProfile {
  customerId: string | undefined;
  profile: Profile;
  ownerOnly: OwnerOnly | undefined;
  /** The sales facts that come with the profile. */
  salesFactsPath: string;
  /** As it is named to them and to the model. */
  salesFactsLabel: string;
}

/**
 * Where the owner's own profile is: the data folder. Two things that run without one say so:
 * the release check names the file (AADI_PROFILE_FILE), and an explicit .env (the tests' fixture,
 * env_load.ts) brings the profile beside it.
 */
function ownerProfileFile(env: NodeJS.ProcessEnv, dataFolder: string | undefined): string {
  const named = env.AADI_PROFILE_FILE?.trim();
  if (named) return resolve(named);
  const envFile = (env.DOTENV_PATH ?? env.DOTENV_CONFIG_PATH)?.trim();
  const beside = envFile ? join(dirname(resolve(envFile)), PROFILE_FILE) : "";
  return beside && existsSync(beside) ? beside : join(dataFolder ? resolve(dataFolder) : process.cwd(), PROFILE_FILE);
}

/** The profile this process runs with. Throws rather than fall back to anyone else's. */
export function loadProfile(env: NodeJS.ProcessEnv = process.env, root: string = appRoot()): LoadedProfile {
  const customerId = customerIdFrom(env);
  const configured = env.AADI_DATA_DIR?.trim();
  if (customerId !== undefined) {
    if (!configured) throw new Error(`Customer ${customerId}: AADI_DATA_DIR is not set.`);
    const dir = resolve(configured);
    // A checkout or release can hold the owner's .env, database and profile.
    if (inside(dir, root)) throw new Error(`Customer ${customerId}: AADI_DATA_DIR is inside the code folder.`);
    try {
      const reader = Reader.of(readJson(join(dir, PROFILE_FILE)), "", ["customerId", ...PROFILE_FIELDS]);
      if (reader.text("customerId", 40) !== customerId) throw new Error("customerId is another customer's.");
      return {
        customerId, profile: readProfile(reader), ownerOnly: undefined,
        salesFactsPath: join(dir, "sales_facts.md"), salesFactsLabel: "sales_facts.md",
      };
    } catch (error) {
      throw new Error(`Customer ${customerId}: ${PROFILE_FILE} can't be used: ${(error as Error).message} Aadi did not start.`);
    }
  }
  const file = ownerProfileFile(env, configured);
  try {
    const raw = readJson(file);
    if (typeof raw === "object" && raw !== null && "customerId" in raw) {
      throw new Error("it is a customer's, and AADI_CUSTOMER_ID is not set.");
    }
    const reader = Reader.of(raw, "", [...PROFILE_FIELDS, "ownerOnly"]);
    const own = reader.object("ownerOnly", ["notesKey", "recordName", "salesFactsFile", "repository", "localModelUrl"]);
    const repository = own.object("repository", ["owner", "name"]);
    const salesFactsFile = own.text("salesFactsFile", 120);
    return {
      customerId: undefined,
      profile: readProfile(reader),
      ownerOnly: {
        notesKey: own.text("notesKey", 40),
        recordName: own.text("recordName", 40, { shape: NAME }),
        salesFactsFile,
        repository: { owner: repository.text("owner", 80), name: repository.text("name", 80) },
        localModelUrl: own.text("localModelUrl", 200, { fallback: "" }),
      },
      salesFactsPath: join(root, salesFactsFile),
      salesFactsLabel: salesFactsFile,
    };
  } catch (error) {
    throw new Error(`The owner's ${PROFILE_FILE} (${file}) can't be used: ${(error as Error).message} Aadi did not start.`);
  }
}

const loaded = loadProfile();
const { profile, ownerOnly } = loaded;

/** Undefined in the owner's own Aadi. */
export const CUSTOMER: string | undefined = loaded.customerId;
export const OWNER_NAME = profile.name;
export const OWNER_FULL_NAME = profile.fullName;
export const COMPANY = profile.company.name;

/** Written into stored conversation rows and looked for there again, so it must never change for a
 *  database that is in use, even when the person's name does. */
export const RECORD_NAME = ownerOnly?.recordName ?? "the user";
/** The person's own action items in stored notes, and in what the notes model returns. Never changes either. */
export const NOTES_KEY = ownerOnly?.notesKey ?? "user";

export const WORK_EMAIL = profile.emails.work;
/** Empty when no personal mailbox is known. */
export const PERSONAL_EMAIL = profile.emails.personal;
export const PROFILE_EMAILS: readonly string[] =
  [WORK_EMAIL, PERSONAL_EMAIL, ...profile.emails.other].filter(Boolean);

/** Colleagues' mail domain. Without one it is a name no address can have, so nobody passes for a colleague. */
export const COMPANY_DOMAIN = profile.company.domain || "no-company-domain.invalid";
export const COLLEAGUES = profile.company.domain ? `${profile.company.domain} colleagues` : "colleagues";
export const COMPANY_AND_SITE = profile.company.domain ? `${COMPANY} (${profile.company.domain})` : COMPANY;
export const PARTNER_DOMAINS: readonly string[] = profile.partnerDomains;
/** "Founder, Northwind": the line under their name. */
export const JOB_LINE = [profile.company.role, COMPANY].filter(Boolean).join(", ");

export const MEETING_NOTE = profile.meetingNote;
export const SALES_INTRO = profile.sales.intro;
/** What a pitch can be for: "Northwind, Freight or Tracking". */
export const PITCHED = joined([COMPANY, ...profile.sales.products], "or");
export const SALES_POSITIONING = profile.sales.positioning.length > 0
  ? profile.sales.positioning.join("\n")
  : `Work out what kind of business the prospect runs and what it is likely to need. Place ${COMPANY} by the points in SALES FACTS that answer that need, and by nothing that SALES FACTS doesn't say.`;
export const LEGAL_NAME = profile.company.legalName;
export const POSTAL_ADDRESS = profile.company.address;
/** Follow-up sequences go out by themselves, from a company address and with the sender's legal
 *  name and postal address in the footer. Without those they stay off, whatever the settings say. */
export const SEQUENCES_POSSIBLE = Boolean(profile.company.domain && LEGAL_NAME && POSTAL_ADDRESS);

export const EXAMPLE_CLIENT = profile.examples.client;
export const EXAMPLE_FACT_SECTION = profile.examples.factSection;
export const SALES_FACTS_FILE = loaded.salesFactsPath;
export const SALES_FACTS_LABEL = loaded.salesFactsLabel;

/** The repository Aadi builds itself in. Only the owner's Aadi has one. */
export const REPOSITORY = ownerOnly?.repository;
export const LOCAL_MODEL_URL = ownerOnly?.localModelUrl ?? "";

/** The {{…}} in prompts/. */
const PROMPT_VALUES: Readonly<Record<string, string>> = {
  name: OWNER_NAME,
  NAME: OWNER_NAME.toUpperCase(),
  company: COMPANY,
  colleagues: COLLEAGUES,
  outside: profile.company.domain ? `not @${profile.company.domain}` : `not at ${COMPANY}`,
  about: [
    `- ${profile.location ? `Based in ${profile.location}. ` : ""}Timezone: ${TIME_ZONE}.`,
    ...profile.about.map((line) => `- ${line}`),
  ].join("\n"),
  languages: profile.languages,
};

/** A prompt file with the person's details in place. In one pass: a detail is never read as a placeholder. */
export function fillPrompt(text: string, file: string): string {
  return text.replace(/\{\{([^{}]*)\}\}/g, (_match, key: string) => {
    const value = Object.hasOwn(PROMPT_VALUES, key) ? PROMPT_VALUES[key] : undefined;
    if (value === undefined) throw new Error(`prompts/${file}: nothing is called "{{${key}}}".`);
    return value;
  });
}

const PRONOUN_SETS = { she: "she/her", they: "they/them" } as const;

/** The instructions are written with "he". Empty for somebody whose pronoun that is. */
export const PRONOUN_NOTE = profile.pronouns === "he"
  ? ""
  : `These instructions, tool descriptions and records may call ${OWNER_NAME} "he". ${OWNER_NAME}'s pronouns are ${PRONOUN_SETS[profile.pronouns]}: use those in everything you write about ${OWNER_NAME}, never "he", "him" or "his".`;
