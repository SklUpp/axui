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

/** True when a control's label, description, or resource id is destructive or ends the session. */
export function isCrawlerUnsafeLabel(text?: string, desc?: string, id?: string): boolean {
  if (destructiveIn(text, desc) !== undefined) return true;
  for (const value of [text, desc]) {
    if (value !== undefined && SESSION_ENDING_WORDS.test(value)) return true;
  }
  // Resource ids use separators the word lookarounds treat as part of a word.
  const idWords = id?.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (idWords === undefined || idWords === "") return false;
  return destructiveIn(idWords) !== undefined || SESSION_ENDING_WORDS.test(idWords);
}
