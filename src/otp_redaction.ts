/**
 * One-time codes, the one place they are recognised. A 4-8 digit code (or a
 * split one: "482-913", "482 913", "4829 1301") is redacted only when a code
 * word is next to it: right after it in the same sentence ("OTP: 482913",
 * "your verification code is 551204", "आपका OTP 482913 है"), or right before it
 * ("482913 is your OTP"). Plain numbers are left alone: phone numbers, amounts,
 * dates, times, order and invoice numbers, and meeting IDs. A digit run that is
 * part of a longer number is never a code. Pure: no imports, so it can run anywhere.
 */

/** What stands in a code's place. */
export const REDACTED_CODE = "[redacted]";

/** OTP, one-time password/code (a "one-time" fee is not one), passcode, verification / security / auth / login code, PIN, 2FA. */
const CODE_WORD = String.raw`(?:otps?|one[-\s]?time[-\s]+(?:\p{L}+[-\s]+)?(?:password|passcode|pass|pin|code|key|token)s?|pass[-\s]?codes?|verification\s+codes?|verify\s+codes?|security\s+codes?|auth(?:entication)?\s+codes?|2fa(?:\s+codes?)?|two[-\s]factor(?:\s+codes?)?|login\s+codes?|pins?(?!\s*-?\s*codes?(?![\p{L}])))`;

/** "PIN code" alone is a postal code in India; "pincode" never matches as one word. */
const CODE_WORD_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])${CODE_WORD}(?![\p{L}])`, "giu");

/** A code-shaped digit run that is not part of a longer number, a date, a time or an amount. */
const TOKEN = (
  String.raw`(?<![\p{N}]|[\p{N}][ \-/.:,]|[₹$€£]\s?|(?<![\p{L}])(?:rs|inr|usd|eur|gbp)\.?\s?)` +
    String.raw`(?:\d{3}[-\s]\d{3}|\d{4}[-\s]\d{4}|\d{4,8})` +
    String.raw`(?![\p{N}]|[ \-/.:,]?\p{N}|\s?(?:%|am|pm|hrs?|mins?|rs|inr|rupees?|usd|dollars?)(?![\p{L}]))`
);
const TOKEN_RE = new RegExp(TOKEN, "giu");

/** The last four digits a bank shows of a card or account ("ending 9333", "XX1234"): never a code. */
const CARD_TAIL_BEFORE = /(?:\bend(?:ing|s)(?:\s+(?:with|in|on))?\s*|[x*•]{2,}[\s-]*)$/iu;

function isCardTail(text: string, start: number, token: string): boolean {
  return /^\d{4}$/.test(token) && CARD_TAIL_BEFORE.test(text.slice(Math.max(0, start - 24), start));
}

/** After the code word, the same line and sentence, this many characters at most. */
const AFTER_WINDOW = 40;
/** Before the code word: a few words of glue ("is your", "as the", "आपका"), nothing else. */
const beforeGlue = (word: string): RegExp =>
  new RegExp(String.raw`^[ \t]*(?:[-–—:][ \t]*)?(?:[\p{L}\p{M}]+[ \t]+){0,4}${word}(?![\p{L}])`, "iu");
const BEFORE_GLUE = beforeGlue(CODE_WORD);

function codeWordEnds(text: string, words: RegExp): number[] {
  return [...text.matchAll(words)].map((match) => (match.index ?? 0) + match[0].length);
}

function followsCodeWord(text: string, start: number, ends: readonly number[]): boolean {
  return ends.some((end) => {
    if (end > start || start - end > AFTER_WINDOW) {
      return false;
    }
    // Same line and same sentence: a full stop, ! or ? followed by a space ends it.
    return !/\n|[.!?।](?:\s|$)/.test(text.slice(end, start));
  });
}

/**
 * What comes right before a real year: a month ("13 Dec 2026", "Dec 13, 2026", "Dec-2026"), a
 * word that takes a year ("since 2024", but not "key in 2024"), or a copyright mark. A number
 * that only looks like a year has none of these and is treated like any other code.
 */
const YEAR_BEFORE = new RegExp(
  String.raw`(?:(?<!\p{L})(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?[\s'’-]+(?:\d{1,2}(?:st|nd|rd|th)?,?\s+)?` +
    String.raw`|(?<!\p{L})(?:(?<!(?:key|type|punch|enter|fill|put|log|sign)(?:ed|ing)?\s+)in|since|during|until|till|year|copyright|fy)\s+|(?<!\p{L})fy|(?:©|\(c\))\s*)$`,
  "iu",
);

function isDateYear(text: string, start: number, token: string): boolean {
  return /^(?:19|20)\d{2}$/.test(token) && YEAR_BEFORE.test(text.slice(Math.max(0, start - 32), start));
}

function redactBeside(text: string, words: RegExp, glue: RegExp): string {
  const ends = codeWordEnds(text, words);
  if (ends.length === 0) {
    return text;
  }
  return text.replace(TOKEN_RE, (token: string, offset: number) =>
    !isCardTail(text, offset, token) &&
    !isDateYear(text, offset, token) &&
    (followsCodeWord(text, offset, ends) || glue.test(text.slice(offset + token.length)))
      ? REDACTED_CODE
      : token,
  );
}

/** Replaces each one-time code next to a code word with "[redacted]". */
export function redactOtpCodes(text: string): string {
  return redactBeside(text, CODE_WORD_RE, BEFORE_GLUE);
}

/** True when the text carries a one-time code next to a code word. */
export function hasOtpCode(text: string): boolean {
  return redactOtpCodes(text) !== text;
}

// ---------------------------------------------------------------- email

/** "Booking confirmation code": his reference for a booking, not a code for signing in. */
const BOOKING = String.raw`(?:bookings?|reservations?|orders?|tickets?|flights?|hotels?)`;
/** Code names that are common in sign-in emails, on top of CODE_WORD. */
const MAIL_CODE_WORD = String.raw`(?:${CODE_WORD}|(?:sign[-\s]?in|log[-\s]?in|access|(?<!${BOOKING}\s+)confirmation|activation|device|temporary|single[-\s]?use)\s+codes?)`;
const MAIL_CODE_WORD_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])${MAIL_CODE_WORD}(?![\p{L}])`, "giu");
const MAIL_BEFORE_GLUE = beforeGlue(MAIL_CODE_WORD);

/** "your ChatGPT code", "use this code": a code only when the digits are right beside it. */
const PLAIN_CODE = String.raw`(?:your|this|the|enter|use)\s+(?:[\p{L}\p{N}&.'’-]+\s+){0,3}?codes?`;
/** Codes that are not for signing in. */
const OTHER_CODE = /\b(?:(?:bookings?|reservations?|orders?|tickets?|flights?|hotels?)(?:\s+confirmation)?|promo\w*|coupon|discount|offer|voucher|gift|referral|invite|pin|postal|post|zip|area|country|std|isd|dial\w*|dress|source|product|item|hsn|sac|ifsc|swift|branch|sort|bar|qr|merchant|error|status|tax|gst|colou?r)\s+codes?$/iu;
/** A published code named with its year ("the Building Code 2024"). "This code 2024" gives a code. */
const LAW_CODE = /^(?:the|this)\s.*\b(?:building|residential|electrical|fire|plumbing|mechanical|energy|labou?r|penal|criminal|civil|bankruptcy|insolvency)\s+codes?$/iu;
const JOIN = String.raw`[\s:=*"'“”\-–—]*(?:is\b[\s:=*"'“”\-–—]*)?`;
const PLAIN_THEN_TOKEN = new RegExp(String.raw`(?<![\p{L}\p{N}])(${PLAIN_CODE})(${JOIN})(${TOKEN})`, "giu");
const TOKEN_THEN_PLAIN = new RegExp(String.raw`(${TOKEN})(?=\s+is\s+(${PLAIN_CODE})(?![\p{L}]))`, "giu");
/** A code word and the code on the next line ("Your verification code is\n482913 ..."). */
const WORD_THEN_TOKEN = new RegExp(String.raw`(?<![\p{L}\p{N}])(${MAIL_CODE_WORD}${JOIN})(${TOKEN})`, "giu");
/** Letters and digits ("XK4-92P"), only right after a word that can mean nothing but signing in. */
const WORD_THEN_MIXED = new RegExp(
  String.raw`(?<![\p{L}\p{N}])((?:otps?|one[-\s]?time\s+(?:password|passcode|code)|pass[-\s]?code|(?:verification|security|authentication|sign[-\s]?in|log[-\s]?in|login|device)\s+code)\s*(?:is\b|[:=])[\s:*"'“”]*)([a-z0-9]{2,10}(?:-[a-z0-9]{2,10})?)(?![\p{L}\p{N}-])`,
  "giu",
);
/** Digits set apart one by one, as in a row of boxes: "4 8 2 9 1 3". */
const SPACED_DIGITS = String.raw`(?<![\p{N}]|[\p{N}][\s\-/.:,])\d(?:\s{1,3}\d){3,7}(?![\p{N}]|[\s\-/.:,]\p{N})`;
const STANDING_RE = new RegExp(String.raw`${TOKEN}|${SPACED_DIGITS}`, "giu");
/** What makes a number standing on its own a code: a code word or "code" used for signing in. */
const NEAR_CODE_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${MAIL_CODE_WORD}|${PLAIN_CODE})(?![\p{L}])`, "giu");
/** A label that says what a number on its own is, when it is not a code. */
const OTHER_LABEL = /(?:\b(?:amount|total|subtotal|balance|order|invoice|booking|reference|ref|pnr|txn|transaction|account|a\/c|phone|mobile|id|no|number|(?:pin|zip|postal)\s*code)\.?|#)\s*[:#]?\s*$/iu;
const STANDING_AFTER = 200;
const STANDING_BEFORE = 80;

/** On a line of its own, or a sentence of its own where the line breaks are gone (a Gmail preview). */
function standsAlone(text: string, start: number, end: number): boolean {
  return /(?:^|\n|[.!?:,।])[ \t*_>|]*$/u.test(text.slice(0, start).slice(-12)) &&
    /^[ \t*_|]*(?:$|\r?\n|[.!?।](?:\s|$)|\s\p{Lu})/u.test(text.slice(end, end + 12));
}

function signInMentions(text: string): Array<{ start: number; end: number }> {
  return [...text.matchAll(NEAR_CODE_RE)]
    .filter((match) => !OTHER_CODE.test(match[0]))
    .map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
}

/**
 * The text of an email with its one-time and sign-in codes replaced by "[redacted]", for
 * anything that hands mail to a model, stores it or logs it. It applies the shared rule above
 * and the layouts only emails use: a code on its own line, or under a subject that says a code
 * is inside. Amounts, dates, times, references and card endings stay. Call it on each field
 * before cutting it short, since a cut can remove the word that gives a code away. Never use it
 * on a draft: what he approves and sends must stay exactly as written.
 */
export function redactEmailCodes(text: string, subject = ""): string {
  if (!/\d/.test(text) && !/code|otp/i.test(text)) {
    return text;
  }
  let out = text
    .replace(WORD_THEN_MIXED, (whole: string, lead: string, token: string) =>
      /[A-Z]/.test(token) && (/\d/.test(token) || /^[A-Z]{3,5}-[A-Z]{3,5}$/.test(token)) && token.length >= 5 && !/^X+\d{4}$/.test(token)
        ? `${lead}${REDACTED_CODE}`
        : whole)
    .replace(WORD_THEN_TOKEN, (_whole: string, lead: string) => `${lead}${REDACTED_CODE}`)
    .replace(PLAIN_THEN_TOKEN, (whole: string, word: string, join: string, token: string) =>
      OTHER_CODE.test(word) || (LAW_CODE.test(word) && !/\S/.test(join) && /^(?:19|20)\d{2}$/.test(token)) ? whole : `${word}${join}${REDACTED_CODE}`)
    .replace(TOKEN_THEN_PLAIN, (token: string, _token: string, word: string) =>
      OTHER_CODE.test(word) ? token : REDACTED_CODE);
  out = redactBeside(out, MAIL_CODE_WORD_RE, MAIL_BEFORE_GLUE);
  const mentions = signInMentions(out);
  const aboutCode = signInMentions(subject).length > 0;
  if (!aboutCode && mentions.length === 0) {
    return out;
  }
  const source = out;
  return source.replace(STANDING_RE, (token: string, offset: number) => {
    const end = offset + token.length;
    if (isDateYear(source, offset, token) || isCardTail(source, offset, token) || OTHER_LABEL.test(source.slice(Math.max(0, offset - 30), offset))) {
      return token;
    }
    // A preview can be cut right after "482913 is", so the subject alone settles that one.
    if (aboutCode && /^\s+is(?![\p{L}])/iu.test(source.slice(end, end + 6))) {
      return REDACTED_CODE;
    }
    const near = aboutCode || mentions.some((mention) =>
      (offset >= mention.end && offset - mention.end <= STANDING_AFTER) ||
      (mention.start >= end && mention.start - end <= STANDING_BEFORE));
    return near && standsAlone(source, offset, end) ? REDACTED_CODE : token;
  });
}
