// @ts-check
// Dev mode (`ui --dev`): the page follows its files and its server. A changed style sheet is swapped
// in place; any other page file, or a UI started again on a new build, reloads the page.
// A plain script, apart from the modules: a page whose app.js does not even parse still gets its fix.
(() => {
  const token = new URLSearchParams(location.search).get("token") || "";
  /** @type {any} */
  let first = null;
  let style = "";

  /** Something typed or ticked that a reload would lose (the two chat boxes keep their drafts). */
  function unsaved() {
    /** @type {NodeListOf<HTMLInputElement>} */
    const fields = document.querySelectorAll("textarea, input[type=text]");
    const at = /** @type {HTMLElement | null} */ (document.activeElement);
    if (document.documentElement.dataset.unsaved) return true;  // the Source tab saves by itself, in a second
    if (at && at.isContentEditable && !at.closest("#src-ed")) return true;  // the title, being renamed
    if (document.querySelector(".opt input:checked")) return true;  // (a question's card shows one at a time)
    return [...fields].some((el) => el.id !== "c-input" && el.id !== "dev-input" && el.value.trim() &&
      el.getClientRects().length > 0);
  }

  /** @param {string} rev */
  function swapStyle(rev) {
    /** @type {NodeListOf<HTMLLinkElement>} */
    const links = document.querySelectorAll('link[rel="stylesheet"]');
    links.forEach((link) => {
      const next = /** @type {HTMLLinkElement} */ (link.cloneNode());
      next.href = link.href.split("?")[0] + "?v=" + rev;
      next.onload = () => link.remove();  // the old one stays until then: no bare page in between
      next.onerror = () => next.remove();
      link.after(next);
    });
  }

  async function look() {
    let now = null;
    try {
      const r = await fetch("/api/rev", { cache: "no-store", headers: { "X-WLM-Token": token } });
      if (r.ok) now = await r.json();
    } catch (e) { /* the UI is starting again */ }
    if (now) {
      if (!now.dev) return;
      if (!first) { first = now; style = now.style; }
      if ((now.rev !== first.rev || now.page !== first.page) && !unsaved()) { location.reload(); return; }
      if (now.style !== style) { style = now.style; swapStyle(style); }
    }
    setTimeout(look, 1000);
  }
  look();
})();
