/* TripSplit - vanilla JS, no build step. */
"use strict";

const db = supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
const $ = (s) => document.querySelector(s);

const CATS = [
  ["Fuel", "⛽"], ["Food", "🍔"], ["Stay", "🛏️"], ["Toll", "🛣️"],
  ["Repair", "🔧"], ["Tickets", "🎟️"], ["Other", "🧾"],
];
const icon = (c) => (CATS.find((x) => x[0] === c) || ["", "🧾"])[1];

const state = { user: null, trip: null, members: {}, expenses: [], tab: "group", groupView: "people", editing: null, channel: null };
let formCat = "Fuel";

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const toPaise = (amount) => {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(amount));
  if (!match) throw new TypeError("Invalid expense amount");
  const fraction = (match[3] || "").padEnd(3, "0");
  const paise = Number(match[2]) * 100 + Number(fraction.slice(0, 2)) + (Number(fraction[2]) >= 5 ? 1 : 0);
  return match[1] ? -paise : paise;
};
const inrPaise = (paise) => inr(paise / 100);
const dFmt = (iso) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "2-digit" });
const tFmt = (iso) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true });
const COORD = /^-?\d{1,3}\.\d+,-?\d{1,3}\.\d+$/;

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const myName = () => $("#myName").value.trim();

/* ---------- boot ---------- */
async function init() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  const syncOnline = () => ($("#offline").hidden = navigator.onLine);
  addEventListener("online", syncOnline); addEventListener("offline", syncOnline); syncOnline();

  $("#myName").value = localStorage.getItem("ts_name") || "";
  const urlCode = new URLSearchParams(location.search).get("code");
  if (urlCode) $("#joinCode").value = urlCode.toUpperCase().slice(0, 6);

  try {
    let { data: { session } } = await db.auth.getSession();
    if (!session) {
      const { data, error } = await db.auth.signInAnonymously();
      if (error) throw error;
      session = data.session;
    }
    state.user = session.user;
  } catch (e) {
    $("#home").insertAdjacentHTML("afterbegin",
      `<div class="card">⚠️ Could not sign in: ${esc(e.message)}<br><span class="muted">Check config.js and that Anonymous sign-ins are enabled in Supabase.</span></div>`);
    return;
  }
  await loadTrips();
  const last = localStorage.getItem("ts_last");
  if (last && !urlCode) {
    const { data } = await db.from("trips").select("*").eq("id", last).maybeSingle();
    if (data) openTrip(data);
  }
}

/* ---------- home ---------- */
async function loadTrips() {
  const { data, error } = await db.from("trips").select("id,name,code,created_at").order("created_at", { ascending: false });
  if (error) return toast(error.message);
  $("#myTripsWrap").hidden = !data.length;
  $("#tripList").innerHTML = data.map((t) =>
    `<button class="trip-item" data-id="${esc(t.id)}">${esc(t.name)} <span>${esc(t.code)}</span></button>`).join("");
  $("#tripList").onclick = (e) => {
    const b = e.target.closest(".trip-item"); if (!b) return;
    openTrip(data.find((t) => t.id === b.dataset.id));
  };
}

function needName() {
  const n = myName();
  if (!n) { toast("Enter your name first"); $("#myName").focus(); return null; }
  localStorage.setItem("ts_name", n);
  return n;
}

$("#createBtn").onclick = async () => {
  const n = needName(); if (!n) return;
  const name = $("#newTrip").value.trim();
  if (!name) return toast("Give the trip a name");
  const { data, error } = await db.rpc("create_trip", { p_name: name, p_display: n });
  if (error) return toast(error.message);
  $("#newTrip").value = "";
  openTrip(data);
};

$("#joinBtn").onclick = async () => {
  const n = needName(); if (!n) return;
  const code = $("#joinCode").value.trim();
  if (code.length !== 6) return toast("Code is 6 characters");
  const { data, error } = await db.rpc("join_trip", { p_code: code, p_display: n });
  if (error) return toast(error.message);
  history.replaceState(null, "", location.pathname);
  $("#joinCode").value = "";
  openTrip(data);
};

/* ---------- trip ---------- */
async function openTrip(t) {
  state.trip = t; state.tab = "group";
  localStorage.setItem("ts_last", t.id);
  $("#home").hidden = true; $("#trip").hidden = false;
  window.scrollTo(0, 0);
  await load();
  subscribe();
}

function closeTrip() {
  if (state.channel) { db.removeChannel(state.channel); state.channel = null; }
  state.trip = null; localStorage.removeItem("ts_last");
  $("#trip").hidden = true; $("#home").hidden = false;
  loadTrips();
}

async function load() {
  const id = state.trip.id;
  const [m, e] = await Promise.all([
    db.from("members").select("user_id,display_name").eq("trip_id", id),
    db.from("expenses").select("*").eq("trip_id", id).order("created_at", { ascending: false }),
  ]);
  if (m.error || e.error) return toast((m.error || e.error).message);
  state.members = Object.fromEntries(m.data.map((x) => [x.user_id, x.display_name]));
  state.expenses = e.data;
  render();
}

function subscribe() {
  if (state.channel) db.removeChannel(state.channel);
  const reload = debounce(load, 300);
  const id = state.trip.id;
  state.channel = db.channel("trip-" + id)
    .on("postgres_changes", { event: "*", schema: "public", table: "expenses", filter: "trip_id=eq." + id }, reload)
    .on("postgres_changes", { event: "*", schema: "public", table: "members", filter: "trip_id=eq." + id }, reload)
    .subscribe();
}

/* ---------- calculations ---------- */
function stats() {
  const g = state.expenses.filter((e) => e.type === "group");
  const total = g.reduce((s, e) => s + toPaise(e.amount), 0);
  const paid = {};
  Object.keys(state.members).forEach((id) => (paid[id] = 0));
  g.forEach((e) => (paid[e.user_id] = (paid[e.user_id] || 0) + toPaise(e.amount)));
  const ids = Object.keys(paid).sort();
  const baseShare = ids.length ? Math.floor(total / ids.length) : 0;
  const remainder = ids.length ? total % ids.length : 0;
  const personal = state.expenses.filter((e) => e.type === "personal")
    .reduce((s, e) => s + toPaise(e.amount), 0);
  const rows = ids.map((id, i) => {
    const share = baseShare + (i < remainder ? 1 : 0);
    return { id, name: state.members[id] || "Former member", paid: paid[id], share, bal: paid[id] - share };
  });
  return { total, baseShare, remainder, personal, rows, n: ids.length };
}
const visible = () => state.expenses.filter((e) => e.type === state.tab);

function settle(rows) {
  const debtors = rows.filter((r) => r.bal < 0).map((r) => ({ ...r, remaining: -r.bal }))
    .sort((a, b) => b.remaining - a.remaining);
  const creditors = rows.filter((r) => r.bal > 0).map((r) => ({ ...r, remaining: r.bal }))
    .sort((a, b) => b.remaining - a.remaining);
  const transfers = [];
  let d = 0, c = 0;
  while (d < debtors.length && c < creditors.length) {
    const amount = Math.min(debtors[d].remaining, creditors[c].remaining);
    transfers.push({ from: debtors[d], to: creditors[c], amount });
    debtors[d].remaining -= amount;
    creditors[c].remaining -= amount;
    if (!debtors[d].remaining) d++;
    if (!creditors[c].remaining) c++;
  }
  return transfers;
}

/* ---------- render ---------- */
function render() {
  $("#tripTitle").textContent = state.trip.name;
  $("#codeBtn").textContent = "Code: " + state.trip.code + "  ⧉";
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.tab));
  renderSummary(); renderTable();
}

function renderSummary() {
  const s = stats();
  let html = `<div class="stats">
    <div class="stat"><small>Group total</small><b>${inrPaise(s.total)}</b></div>
    <div class="stat mint"><small>My personal</small><b>${inrPaise(s.personal)}</b></div>
  </div>`;
  if (state.tab === "group") {
    const transfers = settle(s.rows);
    html += `<section class="bal settle-card">
      <h2>Settle up</h2>
      <div class="bal-row"><span class="muted">Equal share (${s.n} ${s.n === 1 ? "person" : "people"})${s.remainder ? ` · ${s.remainder} extra ${s.remainder === 1 ? "paisa" : "paise"} split` : ""}</span><b>${inrPaise(s.baseShare)}</b></div>
      ${transfers.length ? transfers.map((t) => {
        const involvesMe = t.from.id === state.user.id || t.to.id === state.user.id;
        const sentence = t.from.id === state.user.id
          ? `You owe ${esc(t.to.name)} ${inrPaise(t.amount)}`
          : t.to.id === state.user.id
            ? `${esc(t.from.name)} owes you ${inrPaise(t.amount)}`
            : `${esc(t.from.name)} owes ${esc(t.to.name)} ${inrPaise(t.amount)}`;
        return `<div class="settle-row${involvesMe ? " mine" : ""}">${sentence}</div>`;
      }).join("") : `<div class="settle-row muted">All settled ✅</div>`}
    </section>`;
  }
  $("#summary").innerHTML = html;
}

function expenseTable(list, group, includePayer) {
  if (!list.length) return `<div class="empty">No ${group ? "group" : "personal"} expenses yet.<br>Tap ＋ to add one.</div>`;
  const total = list.reduce((sum, e) => sum + toPaise(e.amount), 0);
  return `<table class="expense-table">
    <thead><tr><th>When</th><th>What</th><th class="amt">₹</th></tr></thead>
    <tbody>${list.map((e) => {
      const loc = e.location
        ? (COORD.test(e.location)
          ? `<a class="loc" target="_blank" rel="noopener" href="https://maps.google.com/?q=${encodeURIComponent(e.location)}">📍 View on map</a>`
          : `<span class="loc">📍 ${esc(e.location)}</span>`)
        : "";
      const payer = includePayer ? `<span class="payer">Paid by ${esc(state.members[e.user_id] || "Former member")}</span>` : "";
      return `<tr>
        <td><div class="when">${dFmt(e.created_at)}<br>${tFmt(e.created_at)}</div></td>
        <td class="what"><b>${icon(e.category)} ${esc(e.category)}</b><br>${esc(e.cause)}${loc}${payer}
          <div class="expense-actions"><button class="edit-btn" data-edit="${esc(e.id)}" aria-label="Edit expense">Edit</button><button class="delete-btn" data-del="${esc(e.id)}" aria-label="Delete expense">Delete</button></div>
        </td>
        <td class="amt">${inrPaise(toPaise(e.amount))}</td>
      </tr>`;
    }).join("")}</tbody>
    <tfoot><tr><td colspan="2">Subtotal</td><td class="amt">${inrPaise(total)}</td></tr></tfoot>
  </table>`;
}

function renderTable() {
  const list = visible();
  const isG = state.tab === "group";
  if (!isG) {
    $("#tableWrap").innerHTML = expenseTable(list, false, false);
    return;
  }
  const s = stats();
  const toggle = `<div class="view-switch" role="group" aria-label="Group expense view">
    <button data-group-view="people" class="${state.groupView === "people" ? "active" : ""}">By person</button>
    <button data-group-view="all" class="${state.groupView === "all" ? "active" : ""}">All entries</button>
  </div>`;
  if (state.groupView === "all") {
    $("#tableWrap").innerHTML = `${toggle}<section class="member-card">${expenseTable(list, true, true)}</section>`;
    return;
  }
  const openAll = s.n <= 4;
  $("#tableWrap").innerHTML = toggle + s.rows.map((r) => {
    const expenses = list.filter((e) => e.user_id === r.id);
    const net = r.bal > 0
      ? `<span class="pos">gets back ${inrPaise(r.bal)}</span>`
      : r.bal < 0
        ? `<span class="neg">owes ${inrPaise(-r.bal)}</span>`
        : `<span class="muted">settled</span>`;
    return `<details class="member-card" ${(openAll || r.id === state.user.id) ? "open" : ""}>
      <summary><span class="member-name">${esc(r.name)}${r.id === state.user.id ? " (you)" : ""}</span>
        <span class="member-paid">Paid ${inrPaise(r.paid)}</span><span class="member-net">${net}</span>
      </summary>
      ${expenses.length ? expenseTable(expenses, true, false) : `<div class="empty">No expenses yet</div>`}
    </details>`;
  }).join("");
}

/* ---------- events ---------- */
$("#backBtn").onclick = closeTrip;
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => { state.tab = b.dataset.tab; render(); }));

$("#codeBtn").onclick = async () => {
  const link = `${location.origin}${location.pathname}?code=${state.trip.code}`;
  const text = `Join my trip "${state.trip.name}" on TripSplit. Code: ${state.trip.code}\n${link}`;
  try {
    if (navigator.share) await navigator.share({ title: "TripSplit", text });
    else { await navigator.clipboard.writeText(text); toast("Invite copied"); }
  } catch { /* cancelled */ }
};

$("#tableWrap").onclick = async (e) => {
  const view = e.target.closest("[data-group-view]");
  if (view) {
    state.groupView = view.dataset.groupView;
    renderTable();
    return;
  }
  const ed = e.target.closest("[data-edit]"), de = e.target.closest("[data-del]");
  if (ed) openSheet(state.expenses.find((x) => x.id === ed.dataset.edit));
  if (de && confirm("Delete this expense?")) {
    const { error } = await db.from("expenses").delete().eq("id", de.dataset.del);
    if (error) return toast(error.message);
    load();
  }
};

$("#leaveBtn").onclick = async () => {
  if (!confirm("Leave this trip? Your past expenses stay in the trip.")) return;
  const { error } = await db.from("members").delete().eq("trip_id", state.trip.id).eq("user_id", state.user.id);
  if (error) return toast(error.message);
  closeTrip();
};

/* ---------- add / edit sheet ---------- */
function renderChips() {
  $("#chips").innerHTML = CATS.map(([c, i]) =>
    `<button type="button" data-cat="${c}" class="${c === formCat ? "on" : ""}">${i} ${c}</button>`).join("");
}
$("#chips").onclick = (e) => {
  const b = e.target.closest("[data-cat]"); if (!b) return;
  formCat = b.dataset.cat; renderChips();
};

function openSheet(exp) {
  state.editing = exp ? exp.id : null;
  $("#sheetTitle").textContent = exp ? "Edit expense" : "Add expense";
  $("#fAmount").value = exp ? exp.amount : "";
  $("#fCause").value = exp ? exp.cause : "";
  $("#fLoc").value = exp?.location || "";
  formCat = exp ? exp.category : "Fuel";
  const type = exp ? exp.type : state.tab;
  $("#tGroup").checked = type === "group"; $("#tPersonal").checked = type === "personal";
  renderChips();
  $("#sheet").hidden = false;
  setTimeout(() => $("#fAmount").focus(), 50);
}
const closeSheet = () => ($("#sheet").hidden = true);
$("#fab").onclick = () => openSheet(null);
$("#cancelBtn").onclick = closeSheet;
document.querySelector(".sheet-bg").onclick = closeSheet;

$("#locBtn").onclick = () => {
  if (!navigator.geolocation) return toast("Location not supported");
  $("#locBtn").disabled = true;
  navigator.geolocation.getCurrentPosition(
    (p) => { $("#fLoc").value = p.coords.latitude.toFixed(5) + "," + p.coords.longitude.toFixed(5); $("#locBtn").disabled = false; },
    () => { toast("Couldn't get location"); $("#locBtn").disabled = false; },
    { enableHighAccuracy: true, timeout: 10000 }
  );
};

$("#form").onsubmit = async (ev) => {
  ev.preventDefault();
  const amount = parseFloat($("#fAmount").value);
  if (!(amount > 0)) return toast("Enter a valid amount");
  const row = {
    amount,
    cause: $("#fCause").value.trim(),
    category: formCat,
    type: document.querySelector("input[name=ftype]:checked").value,
    location: $("#fLoc").value.trim() || null,
  };
  $("#saveBtn").disabled = true;
  const { error } = state.editing
    ? await db.from("expenses").update(row).eq("id", state.editing)
    : await db.from("expenses").insert({ ...row, trip_id: state.trip.id });
  $("#saveBtn").disabled = false;
  if (error) return toast(error.message);
  closeSheet();
  state.tab = row.type;
  load();
};

/* ---------- image backup (drawn on canvas, no extra library) ---------- */
function fit(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  while (text.length > 1 && ctx.measureText(text + "…").width > maxW) text = text.slice(0, -1);
  return text + "…";
}

function drawBackup(ctx) {
  const W = 1000, P = 32, RH = 46;
  const g = state.tab === "group", s = stats(), list = visible();
  const C = { ink: "#23324d", muted: "#7a8aa6", line: "#e5ebf5", pri: "#5b8def", soft: "#e6efff" };
  let y = P;
  ctx.fillStyle = "#f4f8ff"; ctx.fillRect(0, 0, W, 1000000);

  ctx.fillStyle = C.ink; ctx.font = "bold 32px system-ui,sans-serif"; ctx.textBaseline = "top";
  ctx.fillText(`${state.trip.name} · ${g ? "Group" : "Personal"} expenses`, P, y); y += 44;
  ctx.fillStyle = C.muted; ctx.font = "18px system-ui,sans-serif";
  ctx.fillText(`Backup taken ${dFmt(new Date())} ${tFmt(new Date())}  ·  Code ${state.trip.code}`, P, y); y += 40;

  if (g) {
    ctx.fillStyle = C.ink; ctx.font = "bold 22px system-ui,sans-serif";
    ctx.fillText(`Group total ${inrPaise(s.total)}  ·  Equal share ${inrPaise(s.baseShare)} (${s.n})${s.remainder ? ` + ${s.remainder} extra ${s.remainder === 1 ? "paisa" : "paise"}` : ""}`, P, y); y += 36;
    ctx.fillStyle = C.ink; ctx.font = "bold 20px system-ui,sans-serif";
    ctx.fillText("Settle up", P, y); y += 28;
    const transfers = settle(s.rows);
    ctx.font = "18px system-ui,sans-serif";
    if (transfers.length) {
      transfers.forEach((t) => {
        const sentence = t.from.id === state.user.id
          ? `You owe ${t.to.name} ${inrPaise(t.amount)}`
          : t.to.id === state.user.id
            ? `${t.from.name} owes you ${inrPaise(t.amount)}`
            : `${t.from.name} owes ${t.to.name} ${inrPaise(t.amount)}`;
        ctx.fillStyle = t.from.id === state.user.id || t.to.id === state.user.id ? C.pri : C.ink;
        ctx.fillText(fit(ctx, sentence, W - 2 * P), P, y); y += 28;
      });
    } else {
      ctx.fillStyle = C.muted; ctx.fillText("All settled ✅", P, y); y += 28;
    }
    y += 14;
  }

  const X = { when: P + 10, what: 230, by: 640, amt: W - P - 10 };
  const drawTable = (entries, showPayer, totalLabel) => {
    ctx.fillStyle = C.soft; ctx.fillRect(P, y, W - 2 * P, 40);
    ctx.fillStyle = C.pri; ctx.font = "bold 16px system-ui,sans-serif";
    ctx.fillText("WHEN", X.when, y + 11); ctx.fillText("WHAT", X.what, y + 11);
    if (showPayer) ctx.fillText("PAID BY", X.by, y + 11);
    ctx.textAlign = "right"; ctx.fillText("AMOUNT", X.amt, y + 11); ctx.textAlign = "left";
    y += 40;
    entries.forEach((e, i) => {
      ctx.fillStyle = i % 2 ? "#f8fbff" : "#ffffff"; ctx.fillRect(P, y, W - 2 * P, RH);
      ctx.fillStyle = C.muted; ctx.font = "15px system-ui,sans-serif";
      ctx.fillText(`${dFmt(e.created_at)} ${tFmt(e.created_at)}`, X.when, y + 14);
      ctx.fillStyle = C.ink; ctx.font = "16px system-ui,sans-serif";
      const what = `${e.category}${e.cause ? " · " + e.cause : ""}${e.location ? "  📍" : ""}`;
      ctx.fillText(fit(ctx, what, (showPayer ? X.by : X.amt - 120) - X.what - 12), X.what, y + 13);
      if (showPayer) {
        ctx.fillStyle = C.muted;
        ctx.fillText(fit(ctx, state.members[e.user_id] || "Former member", 200), X.by, y + 13);
      }
      ctx.fillStyle = C.ink; ctx.font = "bold 17px system-ui,sans-serif";
      ctx.textAlign = "right"; ctx.fillText(inrPaise(toPaise(e.amount)), X.amt, y + 13); ctx.textAlign = "left";
      y += RH;
    });
    const subtotal = entries.reduce((sum, e) => sum + toPaise(e.amount), 0);
    ctx.fillStyle = C.soft; ctx.fillRect(P, y, W - 2 * P, 42);
    ctx.fillStyle = C.ink; ctx.font = "bold 17px system-ui,sans-serif";
    ctx.fillText(`${totalLabel} (${entries.length} entries)`, X.when, y + 12);
    ctx.textAlign = "right"; ctx.fillText(inrPaise(subtotal), X.amt, y + 12); ctx.textAlign = "left";
    y += 42 + 12;
  };

  if (g && state.groupView === "people") {
    s.rows.forEach((r) => {
      const entries = list.filter((e) => e.user_id === r.id);
      const balance = r.bal > 0 ? `gets back ${inrPaise(r.bal)}` : r.bal < 0 ? `owes ${inrPaise(-r.bal)}` : "settled";
      ctx.fillStyle = C.ink; ctx.font = "bold 20px system-ui,sans-serif";
      ctx.fillText(fit(ctx, `${r.name}${r.id === state.user.id ? " (you)" : ""} · Paid ${inrPaise(r.paid)} · ${balance}`, W - 2 * P), P, y);
      y += 30;
      if (entries.length) drawTable(entries, false, "SUBTOTAL");
      else {
        ctx.fillStyle = C.muted; ctx.font = "17px system-ui,sans-serif";
        ctx.fillText("No expenses yet", P + 12, y); y += 30;
      }
      y += 8;
    });
  } else {
    drawTable(list, g, "TOTAL");
  }
  return y + 48 + P;
}

$("#imgBtn").onclick = async () => {
  if (!visible().length) return toast("Nothing to back up yet");
  const probe = document.createElement("canvas").getContext("2d");
  const H = drawBackup(probe);
  const c = document.createElement("canvas");
  const dpr = 2; c.width = 1000 * dpr; c.height = H * dpr;
  const ctx = c.getContext("2d"); ctx.scale(dpr, dpr);
  drawBackup(ctx);
  c.toBlob(async (blob) => {
    const fname = `${state.trip.name.replace(/\W+/g, "-")}-${state.tab}-${new Date().toISOString().slice(0, 10)}.png`;
    const file = new File([blob], fname, { type: "image/png" });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: fname }); return; }
    } catch { return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = fname; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast("Image saved");
  }, "image/png");
};

init();
