// @ts-check
// Settings > iPhone: pair a phone with a QR code, and remove the ones paired (docs/iphone.md). The phones'
// listener is on with `web-latex-mcp ui --remote` only.
import { $, h, api, ago, flash, menuClose } from "./dom.js";
import { uiConfirm, copyWithTick } from "./dialogs.js";

const phone = { /** @type {any} */ timer: null, /** @type {string} */ known: "", pairing: false };

/** @param {any} d */
function deviceRow(d) {
  return h("li", {}, h("span", { class: "pn" }, d.name),
    h("span", { class: "small" }, d.lastSeenAt ? "seen " + ago(d.lastSeenAt) : "paired " + ago(d.pairedAt)),
    h("button", { type: "button", class: "ghost", onclick: () => removePhone(d) }, "Remove"));
}

/** @param {any} d */
async function removePhone(d) {
  if (!(await uiConfirm("Disconnect " + d.name + "?\n\nThis phone will be disconnected until paired again.", { ok: "Disconnect", danger: true }))) return;
  try { await api("POST", "/api/remote", { op: "remove", id: d.id }); } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
  refresh();
}

async function revokeAllPhones() {
  if (!(await uiConfirm("Disconnect all phones?\n\nEvery phone will be disconnected until paired again.", { ok: "Disconnect all", danger: true }))) return;
  try {
    const r = await api("POST", "/api/remote", { op: "revoke-all" });
    flash("Disconnected " + (r.removed || 0) + " phone" + (r.removed === 1 ? "" : "s") + ".", 3500);
  } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
  refresh();
}

async function refresh() {
  clearTimeout(phone.timer);
  /** @type {any} */
  let r;
  try { r = await api("GET", "/api/remote"); } catch (e) { $("#phone-err").textContent = /** @type {Error} */ (e).message; return; }
  $("#phone-off").hidden = r.on;
  $("#phone-on").hidden = !r.on;
  if (!r.on) return;
  const devices = r.devices || [];
  const prevSet = new Set(phone.known ? phone.known.split(" ") : []);
  const ids = devices.map((/** @type {any} */ d) => d.id).join(" ");
  if (phone.pairing && ids !== phone.known) {  // the code was used: find the newly paired phone
    endPairing();
    const added = devices.find((/** @type {any} */ d) => !prevSet.has(d.id)) || devices[devices.length - 1];
    flash(added ? added.name + " is paired." : "", 4000);
  }
  phone.known = ids;
  const where = $("#phone-where");
  if (Array.isArray(r.hostDetails) && r.hostDetails.length) {
    const kinds = { lan: "Same Wi-Fi", tailscale: "Private VPN (Tailscale)", bonjour: "Local network name" };
    where.replaceChildren(
      ...r.hostDetails.flatMap((/** @type {any} */ hd, /** @type {number} */ i) => [
        ...(i ? [" "] : []),
        h("span", { class: "host-chip host-" + hd.kind }, h("span", { class: "host-kind" }, kinds[hd.kind] || hd.kind), " ", hd.address),
      ]),
      " · port " + r.port,
    );
  } else {
    where.textContent = (r.hosts || []).join(", ") + " · port " + r.port;
  }
  const prob = $("#phone-problems");
  if (prob) {
    const list = Array.isArray(r.problems) ? r.problems : [];
    prob.hidden = !list.length;
    prob.textContent = list.length ? "Connection warnings: " + list.join("; ") : "";
    const tech = $("#phone-tech");
    if (tech && list.length) /** @type {HTMLDetailsElement} */ (tech).open = true;
  }
  $("#phone-list").replaceChildren(...devices.map(deviceRow));
  $("#phone-none").hidden = devices.length > 0;
  const revAll = $("#phone-revoke-all");
  if (revAll) revAll.hidden = devices.length < 2;
  if ($("#phone-dlg").open) phone.timer = setTimeout(refresh, phone.pairing ? 1500 : 10000);
}

function endPairing() {
  phone.pairing = false;
  $("#phone-code").hidden = true;
  $("#phone-qr").removeAttribute("src");
  $("#phone-until").textContent = "";
  $("#phone-pair").hidden = false;
}

async function pair() {
  try {
    const p = await api("POST", "/api/remote", { op: "pair" });
    phone.pairing = true;
    $("#phone-qr").src = "data:image/svg+xml;base64," + btoa(p.svg);
    $("#phone-until").textContent = "It works once, until " +
      new Date(p.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + ".";
    $("#phone-copy").onclick = (/** @type {any} */ e) => copyWithTick(e.currentTarget, p.link, "The pairing link");
    $("#phone-code").hidden = false;
    $("#phone-pair").hidden = true;
    refresh();
  } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
}

export function wirePhone() {
  for (const sel of ["#phone-until", "#phone-none", "#phone-problems"]) {
    const el = $(sel);
    if (el && !el.hasAttribute("aria-live")) {
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
    }
  }
  const phoneErr = $("#phone-err");
  if (phoneErr && !phoneErr.hasAttribute("role")) phoneErr.setAttribute("role", "alert");
  $("#set-phone").onclick = () => {
    menuClose($("#set-pop"));
    endPairing();
    $("#phone-err").textContent = "";
    $("#phone-dlg").showModal();
    refresh();
  };
  $("#phone-pair").onclick = pair;
  const revAll = $("#phone-revoke-all");
  if (revAll) revAll.onclick = revokeAllPhones;
  $("#phone-close").onclick = () => $("#phone-dlg").close();
  $("#phone-dlg").addEventListener("close", () => { clearTimeout(phone.timer); endPairing(); });
}
