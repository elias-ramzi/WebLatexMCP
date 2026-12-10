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
  if (!(await uiConfirm("Remove " + d.name + "?\n\nIt is refused from now on, until you pair it again."))) return;
  try { await api("POST", "/api/remote", { op: "remove", id: d.id }); } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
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
  const ids = devices.map((/** @type {any} */ d) => d.id).join(" ");
  if (phone.pairing && ids !== phone.known) {  // the code was used: the phone is in the list below
    endPairing();
    flash(devices.length ? devices[devices.length - 1].name + " is paired." : "", 4000);
  }
  phone.known = ids;
  $("#phone-where").textContent = r.hosts.join(", ") + " · port " + r.port;
  $("#phone-list").replaceChildren(...devices.map(deviceRow));
  $("#phone-none").hidden = devices.length > 0;
  if ($("#phone-dlg").open) phone.timer = setTimeout(refresh, phone.pairing ? 1500 : 10000);
}

function endPairing() {
  phone.pairing = false;
  $("#phone-code").hidden = true;
  $("#phone-qr").removeAttribute("src");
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
  $("#set-phone").onclick = () => {
    menuClose($("#set-pop"));
    endPairing();
    $("#phone-err").textContent = "";
    $("#phone-dlg").showModal();
    refresh();
  };
  $("#phone-pair").onclick = pair;
  $("#phone-close").onclick = () => $("#phone-dlg").close();
  $("#phone-dlg").addEventListener("close", () => { clearTimeout(phone.timer); endPairing(); });
}
