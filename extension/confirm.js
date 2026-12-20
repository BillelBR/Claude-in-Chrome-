// The approval window. Everything shown here was worked out by the extension, not typed by the page.
const rid = new URLSearchParams(location.search).get("rid");
const $ = (id) => document.getElementById(id);
const key = "ask:" + rid;
const d = (await chrome.storage.session.get(key))[key];
if (!d) {
  $("action").textContent = "This request has expired.";
  for (const b of ["deny", "once", "site"]) $(b).hidden = true;
  setTimeout(() => window.close(), 1500);
} else {
  $("action").textContent = d.action;
  for (const [k, v] of d.rows) {
    const row = document.createElement("div");
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v;
    row.append(dt, dd);
    $("rows").append(row);
  }
  $("reason").textContent = d.reason;
  $("site").hidden = !!d.always;
  const answer = async (a) => { await chrome.runtime.sendMessage({ cmd: "confirmAnswer", rid, answer: a }); window.close(); };
  $("deny").addEventListener("click", () => answer("deny"));
  $("once").addEventListener("click", () => answer("once"));
  $("site").addEventListener("click", () => answer("site"));
  $("deny").focus(); // Enter or Space means "no"
  let left = 120;
  const tick = () => { $("left").textContent = `No answer in ${left} s means “don’t allow”.`; if (left-- > 0) setTimeout(tick, 1000); };
  tick();
}
