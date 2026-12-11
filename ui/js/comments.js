// @ts-check
// Comment messages shared by the viewer and the web UI.

/** @typedef {{ id: string, number: number, page?: number, file?: string, line?: number, quote?: string, note: string }} Comment */

const QUOTE_MAX = 300;
export const SEND_MAX = 50;  // comments in one message

/** The open comments in the viewer's order.
 *  @param {unknown} list @returns {Comment[]} */
export function openComments(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((c) => c && typeof c.id === "string" && typeof c.note === "string");
}

/** The requested subset of open comments.
 *  @param {unknown} list @param {unknown} ids @returns {Comment[]} */
export function pickComments(list, ids) {
  if (!Array.isArray(ids)) return [];
  const want = new Set(ids);
  return openComments(list).filter((c) => want.has(c.id)).slice(0, SEND_MAX);
}

/** A selection of the Source tab and what is asked about it.
 *  @param {{ path: string, from: number, to: number, text: string }} at @param {string} note */
export function selectionMessage(at, note) {
  let text = at.text.trim();
  if (text.length > 2 * QUOTE_MAX) text = text.slice(0, 2 * QUOTE_MAX) + "…";
  return "In " + at.path + ":" + at.from + (at.to > at.from ? "-" + at.to : "") + "\n" +
    text.split(/\r?\n/).map((l) => "> " + l).join("\n") + "\n\n" + note.trim();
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

/** @param {Comment[]} comments @param {string | null} doc */
export function allCommentsMessage(comments, doc) {
  const message = commentsMessage(comments, doc);
  if (message.length <= 100_000) return message;
  const surface = doc ? "the document " + JSON.stringify(doc) : "the PDF";
  const filter = doc ? "document: " + JSON.stringify(doc) : "pdfOnly: true";
  return "Address all " + comments.length + " of my open comments on " + surface + ". " +
    "Read them with list_comments (" + filter + "). " +
    (doc ? "Then call resolve_comments for the comments you handled."
      : "Then compile with resolveComments for the comments you handled.") +
    " Say why you left any comments open.";
}
