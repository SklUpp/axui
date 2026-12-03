// Label safety gates: destructive intent (shared with the MCP server) and the
// stricter crawler gate that also treats session-ending controls as unsafe.
// Unicode lookarounds keep Cyrillic labels whole (\b is ASCII-only in JS).

/** Heuristic destructive-intent words; matches the list in docs/MCP.md. */
export const DESTRUCTIVE_WORDS =
  /(?<![\p{L}\p{M}\p{N}_])(?:delete|remove|uninstall|pay|send|transfer|format|reset|erase|wipe|purchase|buy|удалить|удаление|удали|стереть|очистить|сброс|сбросить|форматировать|оплатить|оплата|купить|перевести|перевод|отправить|отправка|деинсталлировать)(?![\p{L}\p{M}\p{N}_])/iu;

/** First input carrying destructive intent, so callers can report which one. */
export function destructiveIn(...texts: (string | undefined)[]): string | undefined {
  for (const text of texts) {
    if (text !== undefined && DESTRUCTIVE_WORDS.test(text)) return text;
  }
  return undefined;
}

/** Extra controls a crawler must never tap, on top of {@link DESTRUCTIVE_WORDS}. */
export const CRAWL_EXTRA_BLOCKLIST = [
  "logout",
  "log out",
  "log off",
  "sign out",
  "sign off",
  "выйти",
  "выход",
] as const;

const SESSION_ENDING_WORDS = new RegExp(
  `(?<![\\p{L}\\p{M}\\p{N}_])(?:${CRAWL_EXTRA_BLOCKLIST.map((word) => word.replace(/ /g, "\\s*")).join("|")})(?![\\p{L}\\p{M}\\p{N}_])`,
  "iu",
);

/** `com.app:id/logOutBtn` -> `log out btn`; punctuation and camelCase split. */
function idWordsOf(id: string): string {
  return id
    .replace(/^.*:id\//, "")
    .replace(/^.*\//, "")
    .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** True when a control's label, description, or resource id is destructive or ends the session. */
export function isCrawlerUnsafeLabel(text?: string, desc?: string, id?: string): boolean {
  if (destructiveIn(text, desc) !== undefined) return true;
  for (const value of [text, desc]) {
    if (value !== undefined && SESSION_ENDING_WORDS.test(value)) return true;
  }
  const idWords = id === undefined || id === "" ? "" : idWordsOf(id);
  if (idWords === "") return false;
  return destructiveIn(idWords) !== undefined || SESSION_ENDING_WORDS.test(idWords);
}

const MAX_DEVICE_TEXT = 512;

/** Strips C0/C1 controls and zero-width/bidi marks, collapses whitespace, caps length. */
export function sanitizeDeviceText(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > MAX_DEVICE_TEXT ? cleaned.slice(0, MAX_DEVICE_TEXT) : cleaned;
}
