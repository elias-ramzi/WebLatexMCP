// @ts-check
// What Claude is sent when a comment's Claude button is pressed in the viewer. Pure: no page needed.

/** @typedef {{ id: string, number: number, page?: number, file?: string, line?: number, quote?: string, note: string }} Comment */

const QUOTE_MAX = 300;
export const SEND_MAX = 50;  // comments in one message

/** The comments asked for, of those still open, in the viewer's order.
 *  @param {unknown} list @param {unknown} ids @returns {Comment[]} */
export function pickComments(list, ids) {
  if (!Array.isArray(list) || !Array.isArray(ids)) return [];
  const want = new Set(ids);
  return list.filter((c) => c && typeof c.id === "string" && typeof c.note === "string" && want.has(c.id)).slice(0, SEND_MAX);
}

/** The message: each comment as the user wrote it, where it is, and how to close it.
 *  @param {Comment[]} comments @param {string | null} doc the Markdown document they are on (null: the PDF) */
export function commentsMessage(comments, doc) {
  const one = comments.length === 1, ids = JSON.stringify(comments.map((c) => c.id));
  const parts = comments.map((c) => {
    const at = c.file ? c.file + ":" + c.line : "page " + c.page + " (no source line found: locate it by its quote)";
    let quote = (c.quote || "").replace(/\s+/g, " ").trim();
    if (quote.length > QUOTE_MAX) quote = quote.slice(0, QUOTE_MAX) + "…";
    return "#" + c.number + " " + at + (quote ? "\n> " + quote : "") + "\n" + c.note.trim();
  });
  return "Address my comment" + (one ? "" : "s") + " on " + (doc || "the PDF") + ":\n\n" + parts.join("\n\n") + "\n\n" +
    (doc ? "Then call resolve_comments with ids " + ids + "." : "Then compile with resolveComments " + ids + ".") +
    (one ? "" : " Leave out the ids you could not handle, and say why.");
}
