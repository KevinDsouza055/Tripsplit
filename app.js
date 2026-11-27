/* TripSplit - vanilla JS, no build step. */
"use strict";

const db = supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
const $ = (s) => document.querySelector(s);

const CATS = [
  ["Fuel", "⛽"], ["Food", "🍔"], ["Stay", "🛏️"], ["Toll", "🛣️"],
  ["Repair", "🔧"], ["Tickets", "🎟️"], ["Other", "🧾"],
];
const icon = (c) => (CATS.find((x) => x[0] === c) || ["", "🧾"])[1];
const categoryLabels = (categories, separator = " · ", escapeNames = true) =>
  (Array.isArray(categories) ? categories : [])
    .map((category) => `${icon(category)} ${escapeNames ? esc(category) : String(category)}`)
    .join(separator);

const state = { user: null, trip: null, members: {}, memberRows: [], expenses: [], tab: "group", groupView: "people", editing: null, channel: null, report: null };
let formCats = new Set(["Fuel"]);
let formPaidBy = "";
let splitAmong = new Set();
let splitEveryone = true;
let formerPaidByName = "";
let formerPaidById = "";
let formerSplitIds = new Set();
let splitTouched = false;
let reportRequest = 0;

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
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.trip) load();
  });
  addEventListener("focus", () => {
    if (state.trip) load();
  });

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
  const { data, error } = await db.from("trips").select("id,name,code,created_at,created_by").order("created_at", { ascending: false });
  if (error) return toast(error.message);
  $("#myTripsWrap").hidden = !data.length;
  $("#tripList").innerHTML = data.map((t) =>
    `<article class="trip-item">
      <button class="trip-enter" data-trip-action="enter" data-trip-id="${esc(t.id)}">
        <strong>${esc(t.name)}</strong><span>${esc(t.code)}</span>
      </button>
      <div class="trip-actions">
        <button class="btn small" data-trip-action="report" data-trip-id="${esc(t.id)}">Report</button>
        <button class="btn small leave-trip-btn" data-trip-action="leave" data-trip-id="${esc(t.id)}">Leave</button>
      </div>
    </article>`).join("");
  $("#tripList").onclick = (e) => {
    const b = e.target.closest("[data-trip-action]"); if (!b) return;
    const trip = data.find((t) => t.id === b.dataset.tripId);
    if (!trip) return;
    if (b.dataset.tripAction === "enter") openTrip(trip);
    if (b.dataset.tripAction === "report") showTripReport(trip);
    if (b.dataset.tripAction === "leave") leaveSavedTrip(trip);
  };
}

async function leaveSavedTrip(trip) {
  if (!confirm(`Leave "${trip.name}"? Shared trip data and expenses will remain for other members. You can rejoin with its code.`)) return;
  const { error } = await db.from("members").delete().eq("trip_id", trip.id).eq("user_id", state.user.id);
  if (error) return toast(error.message);
  if (localStorage.getItem("ts_last") === trip.id) localStorage.removeItem("ts_last");
  if (state.report && state.report.trip.id === trip.id) closeTripReport();
  await loadTrips();
  toast("You left the trip; shared data remains.");
}

async function showTripReport(trip) {
  const request = ++reportRequest;
  $("#tripReport").hidden = false;
  $("#reportTitle").textContent = `${trip.name} · Summary report`;
  $("#reportContent").innerHTML = `<div class="empty">Loading report…</div>`;
  $("#reportCsvBtn").disabled = true;
  $("#tripReport").scrollIntoView({ behavior: "smooth", block: "start" });
  const [membersResult, expensesResult] = await Promise.all([
    db.from("members").select("user_id,display_name").eq("trip_id", trip.id),
    db.from("expenses").select("*").eq("trip_id", trip.id).order("created_at", { ascending: false }),
  ]);
  if (request !== reportRequest) return;
  if (membersResult.error || expensesResult.error) {
    $("#reportContent").innerHTML = `<div class="empty">Could not load this report.</div>`;
    return toast((membersResult.error || expensesResult.error).message);
  }
  const members = Object.fromEntries(membersResult.data.map((m) => [m.user_id, m.display_name]));
  const expenses = expensesResult.data;
  state.report = { trip, members, expenses };
  $("#reportCsvBtn").disabled = !expenses.length;
  renderTripReport(state.report);
}

function renderTripReport(report) {
  const { expenses, members } = report;
  const s = calculateStats(expenses, members);
  const groupExpenses = expenses.filter((e) => e.type === "group");
  const categories = {};
  expenses.forEach((e) => (e.categories || []).forEach((category) => {
    categories[category] = (categories[category] || 0) + 1;
  }));
  const transfers = settle(s.rows);
  const settlementHtml = transfers.length
    ? transfers.map((t) => {
      const sentence = t.from.id === state.user.id
        ? `You owe ${esc(t.to.name)} ${inrPaise(t.amount)}`
        : t.to.id === state.user.id
          ? `${esc(t.from.name)} owes you ${inrPaise(t.amount)}`
          : `${esc(t.from.name)} owes ${esc(t.to.name)} ${inrPaise(t.amount)}`;
      return `<div class="report-line">${sentence}</div>`;
    }).join("")
    : `<div class="report-line muted">All settled ✅</div>`;
  $("#reportContent").innerHTML = `
    <div class="stats report-stats">
      <div class="stat"><small>Group total</small><b>${inrPaise(s.total)}</b></div>
      <div class="stat mint"><small>My personal total</small><b>${inrPaise(s.personal)}</b></div>
    </div>
    <p class="muted privacy-note">Personal expenses are private. This report includes only your own personal entries.</p>
    <section class="report-section"><h3>Settle up</h3>${settlementHtml}</section>
    <section class="report-section"><h3>Category tags</h3>
      ${Object.keys(categories).length
        ? Object.entries(categories).sort((a, b) => b[1] - a[1]).map(([category, count]) =>
          `<div class="report-line"><span>${categoryLabels([category])}</span><b>${count} ${count === 1 ? "entry" : "entries"}</b></div>`).join("")
        : `<div class="muted">No expenses yet.</div>`}
    </section>
    <section class="report-section"><h3>All visible entries (${expenses.length})</h3>
      ${expenses.length ? expenses.map((e) => `
        <article class="report-expense">
          <div class="report-expense-top"><span>${esc(dFmt(e.created_at))} · ${e.type === "group" ? "Group" : "Personal"}</span><b>${inrPaise(toPaise(e.amount))}</b></div>
          <div><strong>${categoryLabels(e.categories)}</strong>${e.cause ? ` · ${esc(e.cause)}` : ""}</div>
          <small>${e.type === "group" ? `Paid by ${esc(members[e.paid_by] || "Former member")}` : `Paid by ${esc(members[e.paid_by] || "You")}`}${e.user_id !== e.paid_by ? ` · added by ${esc(members[e.user_id] || "Former member")}` : ""}</small>
          ${e.type === "group" && Array.isArray(e.split_among) ? `<small class="report-split">${splitSummary(e, members)}</small>` : ""}
        </article>`).join("") : `<div class="empty">No expenses yet.</div>`}
    </section>
    <p class="muted">${groupExpenses.length} group entries · ${expenses.length - groupExpenses.length} personal entries</p>`;
}

function closeTripReport() {
  reportRequest++;
  state.report = null;
  $("#tripReport").hidden = true;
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
  closeTripReport();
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
  const [m, e, requests, approvals] = await Promise.all([
    db.from("members").select("user_id,display_name,joined_at").eq("trip_id", id),
    db.from("expenses").select("*").eq("trip_id", id).order("created_at", { ascending: false }),
    db.from("delete_requests").select("expense_id,trip_id,requested_by,status,rejected_by,created_at").eq("trip_id", id),
    db.from("delete_approvals").select("expense_id,trip_id,user_id,created_at").eq("trip_id", id),
  ]);
  if (!state.trip || state.trip.id !== id) return;
  if (m.error || e.error || requests.error || approvals.error) {
    return toast((m.error || e.error || requests.error || approvals.error).message);
  }
  const previousMembers = state.members;
  state.memberRows = m.data;
  state.members = Object.fromEntries(m.data.map((x) => [x.user_id, x.display_name]));
  const approvalsByExpense = new Map();
  approvals.data.forEach((approval) => {
    const list = approvalsByExpense.get(approval.expense_id) || [];
    list.push(approval.user_id);
    approvalsByExpense.set(approval.expense_id, list);
  });
  const requestsByExpense = new Map(requests.data.map((request) => [request.expense_id, request]));
  const currentMemberIds = new Set(state.memberRows.map((member) => member.user_id));
  state.expenses = e.data.map((expense) => {
    const request = requestsByExpense.get(expense.id);
    if (!request) return { ...expense, deleteInfo: null };
    const approvedIds = (approvalsByExpense.get(expense.id) || []).filter((userId) => currentMemberIds.has(userId));
    const approved = new Set(approvedIds);
    return {
      ...expense,
      deleteInfo: {
        ...request,
        requesterName: state.members[request.requested_by] || "Former member",
        rejectedByName: state.members[request.rejected_by] || "Former member",
        approvals: approvedIds.length,
        totalMembers: state.memberRows.length,
        waitingFor: state.memberRows.filter((member) => !approved.has(member.user_id)),
        approvedByMe: approved.has(state.user.id),
        requestedByMe: request.requested_by === state.user.id,
      },
    };
  });
  if (!$("#sheet").hidden) refreshGroupMemberFields(previousMembers);
  render();
}

function subscribe() {
  if (state.channel) db.removeChannel(state.channel);
  const id = state.trip.id;
  const reload = debounce(() => {
    if (state.trip && state.trip.id === id) load();
  }, 300);
  const channel = db.channel("trip-" + id);
  ["expenses", "members", "delete_requests", "delete_approvals"].forEach((table) => {
    ["INSERT", "UPDATE"].forEach((event) => {
      channel.on("postgres_changes", { event, schema: "public", table, filter: "trip_id=eq." + id }, reload);
    });
    channel.on("postgres_changes", { event: "DELETE", schema: "public", table }, reload);
  });
  state.channel = channel.subscribe();
}

/* ---------- calculations ---------- */
function calculateStats(expenses, members) {
  const g = expenses.filter((e) => e.type === "group");
  const total = g.reduce((s, e) => s + toPaise(e.amount), 0);
  const paid = {};
  const owed = {};
  const ensureMember = (id) => {
    if (!id) throw new TypeError("Group expenses require valid member IDs");
    if (!(id in paid)) paid[id] = 0;
    if (!(id in owed)) owed[id] = 0;
  };
  Object.keys(members).forEach(ensureMember);
  g.forEach((e) => {
    ensureMember(e.paid_by);
    paid[e.paid_by] += toPaise(e.amount);
    const participants = [...new Set(e.split_among === null
      ? Object.keys(members)
      : (Array.isArray(e.split_among) ? e.split_among : []))].sort();
    if (!participants.length) throw new TypeError("Group expenses must include at least one split member");
    participants.forEach(ensureMember);
    const amount = toPaise(e.amount);
    const baseShare = Math.floor(amount / participants.length);
    const extraPaise = amount % participants.length;
    participants.forEach((id, index) => {
      owed[id] += baseShare + (index < extraPaise ? 1 : 0);
    });
  });
  const ids = Object.keys(paid).sort();
  const personal = expenses.filter((e) => e.type === "personal")
    .reduce((s, e) => s + toPaise(e.amount), 0);
  const rows = ids.map((id) => ({
    id,
    name: members[id] || "Former member",
    paid: paid[id],
    owed: owed[id],
    bal: paid[id] - owed[id],
  }));
  return { total, personal, rows, n: ids.length };
}
function stats() {
  return calculateStats(state.expenses, state.members);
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
  renderMembers(); renderSummary(); renderTable();
}

function renderMembers() {
  $("#membersWrap").innerHTML = `<details class="members-card">
    <summary>Members (${state.memberRows.length})</summary>
    <ul>${state.memberRows.map((member) => `
      <li><div><strong>${esc(member.display_name)}${member.user_id === state.user.id ? " (you)" : ""}</strong>
        ${state.trip.created_by === member.user_id ? `<span class="creator-badge">Creator</span>` : ""}
        <small>Joined ${esc(dFmt(member.joined_at))}</small>
      </div></li>`).join("")}
    </ul>
  </details>`;
}

function pendingApprovalsCard() {
  const pending = state.expenses.filter((expense) => expense.deleteInfo?.status === "pending"
    && !expense.deleteInfo.requestedByMe && !expense.deleteInfo.approvedByMe);
  if (!pending.length) return "";
  return `<section class="pending-card">
    <h2>Pending approvals (${pending.length})</h2>
    ${pending.map((expense) => {
      const request = expense.deleteInfo;
      const date = new Date(expense.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
      return `<div class="pending-item">
        <div><strong>${esc(request.requesterName)} wants to delete ${inrPaise(toPaise(expense.amount))}</strong>
          <small>${categoryLabels(expense.categories, " + ")} · ${esc(date)}</small>
        </div>
        <div class="delete-flow-actions">
          <button class="approve-delete-btn" data-delete-respond="${esc(expense.id)}" data-approve="true">Approve delete</button>
          <button class="reject-delete-btn" data-delete-respond="${esc(expense.id)}" data-approve="false">Reject</button>
        </div>
      </div>`;
    }).join("")}
  </section>`;
}

function renderSummary() {
  const s = stats();
  let html = state.tab === "group" ? pendingApprovalsCard() : "";
  html += `<div class="stats">
    <div class="stat"><small>Group total</small><b>${inrPaise(s.total)}</b></div>
    <div class="stat mint"><small>My personal</small><b>${inrPaise(s.personal)}</b></div>
  </div>`;
  if (state.tab === "group") {
    const transfers = settle(s.rows);
    html += `<section class="bal settle-card">
      <h2>Settle up</h2>
      <div class="bal-row"><span class="muted">Each expense is split among its selected members.</span></div>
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

function splitSummary(e, members = state.members) {
  const ids = [...new Set(Array.isArray(e.split_among) ? e.split_among : [])];
  if (ids.length > 3) return `Split: ${ids.length} of ${Math.max(state.memberRows.length, ids.length)} people`;
  return `Split: ${ids.map((id) => esc(members[id] || "Former member")).join(", ")}`;
}

function splitSummaryText(e) {
  const ids = [...new Set(Array.isArray(e.split_among) ? e.split_among : [])];
  if (ids.length > 3) return `Split: ${ids.length} of ${Math.max(state.memberRows.length, ids.length)} people`;
  return `Split: ${ids.map((id) => state.members[id] || "Former member").join(", ")}`;
}

function payerLine(e, members = state.members) {
  const payer = esc(members[e.paid_by] || "Former member");
  const addedBy = e.user_id !== e.paid_by
    ? `<small class="added-by"> · added by ${esc(members[e.user_id] || "Former member")}</small>`
    : "";
  return `<span class="payer">Paid by ${payer}${addedBy}</span>`;
}

function deleteStatus(e) {
  const info = e.deleteInfo;
  if (!info) return "";
  if (info.status === "pending") {
    const waiting = info.waitingFor.map((member) => esc(member.display_name)).join(", ");
    return `<div class="delete-status pending-delete">🕓 Delete requested by ${esc(info.requesterName)} · ${info.approvals}/${info.totalMembers} approved</div>
      <small class="waiting-on">${waiting ? `Waiting on: ${waiting}` : "All members approved"}</small>`;
  }
  if (info.status === "rejected") {
    return `<div class="delete-status rejected-delete">❌ Delete rejected by ${esc(info.rejectedByName)}</div>`;
  }
  return "";
}

function expenseActions(e) {
  const info = e.deleteInfo;
  if (e.type === "group" && info?.status === "pending") {
    if (info.requestedByMe) {
      return `<button class="cancel-delete-btn" data-delete-cancel="${esc(e.id)}">Cancel request</button>`;
    }
    if (info.approvedByMe) return `<small class="approved-note">You approved</small>`;
    return `<button class="approve-delete-btn" data-delete-respond="${esc(e.id)}" data-approve="true">Approve delete</button>
      <button class="reject-delete-btn" data-delete-respond="${esc(e.id)}" data-approve="false">Reject</button>`;
  }
  return `<button class="edit-btn" data-edit="${esc(e.id)}" aria-label="Edit expense">Edit</button>
    <button class="delete-btn" data-del="${esc(e.id)}" aria-label="Delete expense">Delete</button>
    ${e.type === "group" && info?.status === "rejected" && info.requestedByMe
      ? `<button class="cancel-delete-btn" data-delete-cancel="${esc(e.id)}">Dismiss</button>` : ""}`;
}

function expenseTable(list, group) {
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
      return `<tr>
        <td><div class="when">${dFmt(e.created_at)}<br>${tFmt(e.created_at)}</div></td>
        <td class="what"><b>${categoryLabels(e.categories)}</b><br>${esc(e.cause)}${loc}${payerLine(e)}${e.type === "group" && Array.isArray(e.split_among) ? `<small class="split-note">${splitSummary(e)}</small>` : ""}${deleteStatus(e)}
          <div class="expense-actions">${expenseActions(e)}</div>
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
    $("#tableWrap").innerHTML = expenseTable(list, false);
    return;
  }
  const s = stats();
  const toggle = `<div class="view-switch" role="group" aria-label="Group expense view">
    <button data-group-view="people" class="${state.groupView === "people" ? "active" : ""}">By person</button>
    <button data-group-view="all" class="${state.groupView === "all" ? "active" : ""}">All entries</button>
  </div>`;
  if (state.groupView === "all") {
    $("#tableWrap").innerHTML = `${toggle}<section class="member-card">${expenseTable(list, true)}</section>`;
    return;
  }
  const openAll = s.n <= 4;
  $("#tableWrap").innerHTML = toggle + s.rows.map((r) => {
    const expenses = list.filter((e) => e.paid_by === r.id);
    const net = r.bal > 0
      ? `<span class="pos">gets back ${inrPaise(r.bal)}</span>`
      : r.bal < 0
        ? `<span class="neg">owes ${inrPaise(-r.bal)}</span>`
        : `<span class="muted">settled</span>`;
    return `<details class="member-card" ${(openAll || r.id === state.user.id) ? "open" : ""}>
      <summary><span class="member-name">${esc(r.name)}${r.id === state.user.id ? " (you)" : ""}</span>
        <span class="member-paid">Paid ${inrPaise(r.paid)}</span><span class="member-net">${net}</span>
      </summary>
      ${expenses.length ? expenseTable(expenses, true) : `<div class="empty">No expenses yet</div>`}
    </details>`;
  }).join("");
}

/* ---------- events ---------- */
$("#backBtn").onclick = closeTrip;
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => { state.tab = b.dataset.tab; render(); }));

function inviteDetails() {
  const url = new URL(location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("code", state.trip.code);
  return {
    url: url.href,
    text: `Join my trip "${state.trip.name}" on TripSplit. Code: ${state.trip.code}\n${url.href}`,
  };
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* use the compatibility fallback below */ }
  }
  if (typeof document.execCommand !== "function") throw new Error("Clipboard access is unavailable");
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  try {
    input.select();
    if (!document.execCommand("copy")) throw new Error("Copy command was rejected");
  } finally {
    input.remove();
  }
}

async function copyInvite() {
  try {
    await copyText(inviteDetails().text);
    toast("Invite link and code copied");
  } catch {
    toast("Could not copy. Use Share invite or copy the code manually.");
  }
}

$("#codeBtn").onclick = copyInvite;
$("#shareInviteBtn").onclick = async () => {
  const invite = inviteDetails();
  if (!navigator.share) return copyInvite();
  try {
    await navigator.share({ title: `Join ${state.trip.name} on TripSplit`, text: invite.text, url: invite.url });
  } catch (error) {
    if (error.name !== "AbortError") toast("Could not open the share sheet.");
  }
};

function csvCell(value) {
  let text = String(value ?? "");
  if (/^\s*[=+\-@]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}

function paiseDecimal(paise) {
  const value = Math.abs(paise);
  return `${paise < 0 ? "-" : ""}${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function downloadCsv(expenses, members, tripName) {
  if (!expenses.length) return toast("No expenses to export");
  const rows = [
    ["Created at", "Type", "Categories", "Description", "Paid by", "Added by", "Split between", "Amount (INR)", "Location"],
    ...expenses.map((e) => [
      e.created_at,
      e.type,
      categoryLabels(e.categories, " + ", false),
      e.cause,
      members[e.paid_by] || (e.type === "personal" ? "You" : "Former member"),
      e.user_id !== e.paid_by ? members[e.user_id] || "Former member" : "",
      e.type !== "group" ? "" : Array.isArray(e.split_among)
        ? e.split_among.map((id) => members[id] || "Former member").join(" + ")
        : "Everyone",
      paiseDecimal(toPaise(e.amount)),
      e.location || "",
    ]),
  ];
  const content = "\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  const stem = String(tripName).trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/\s+/g, "-") || "trip";
  downloadBlob(new Blob([content], { type: "text/csv;charset=utf-8" }), `${stem}-expenses.csv`);
  toast("CSV downloaded");
}

$("#csvBtn").onclick = () => downloadCsv(state.expenses, state.members, state.trip.name);
$("#reportCsvBtn").onclick = () => {
  if (state.report) downloadCsv(state.report.expenses, state.report.members, state.report.trip.name);
};
$("#reportCloseBtn").onclick = closeTripReport;

async function respondToDelete(expenseId, approve) {
  const { error } = await db.rpc("respond_delete", { p_expense: expenseId, p_approve: approve });
  if (error) return toast(error.message);
  toast(approve ? "Delete approval sent" : "Delete request rejected");
  await load();
}

async function cancelDelete(expenseId) {
  const { error } = await db.rpc("cancel_delete", { p_expense: expenseId });
  if (error) return toast(error.message);
  toast("Delete request dismissed");
  await load();
}

async function deleteExpense(expenseId) {
  const expense = state.expenses.find((item) => item.id === expenseId);
  if (!expense) return toast("Expense not found");
  if (expense.type === "group") {
    if (expense.deleteInfo?.status === "pending") return;
    if (!confirm(`Ask everyone to approve deleting ${inrPaise(toPaise(expense.amount))}?`)) return;
    const { error } = await db.rpc("request_delete", { p_expense: expenseId });
    if (error) return toast(error.message);
    toast("Delete request sent");
    await load();
    return;
  }
  if (!confirm("Delete this expense?")) return;
  const { error } = await db.from("expenses").delete().eq("id", expenseId);
  if (error) return toast(error.message);
  toast("Expense deleted");
  await load();
}

async function handleExpenseAction(e) {
  const view = e.target.closest("[data-group-view]");
  if (view) {
    state.groupView = view.dataset.groupView;
    renderTable();
    return;
  }
  const response = e.target.closest("[data-delete-respond]");
  if (response) return respondToDelete(response.dataset.deleteRespond, response.dataset.approve === "true");
  const cancel = e.target.closest("[data-delete-cancel]");
  if (cancel) return cancelDelete(cancel.dataset.deleteCancel);
  const ed = e.target.closest("[data-edit]"), de = e.target.closest("[data-del]");
  if (ed) openSheet(state.expenses.find((x) => x.id === ed.dataset.edit));
  if (de) return deleteExpense(de.dataset.del);
}

$("#tableWrap").onclick = handleExpenseAction;
$("#summary").onclick = handleExpenseAction;

$("#leaveBtn").onclick = async () => {
  if (!confirm("Leave this trip? Your past expenses stay in the trip.")) return;
  const { error } = await db.from("members").delete().eq("trip_id", state.trip.id).eq("user_id", state.user.id);
  if (error) return toast(error.message);
  closeTrip();
};

/* ---------- add / edit sheet ---------- */
function renderChips() {
  $("#chips").innerHTML = CATS.map(([c, i]) =>
    `<button type="button" data-cat="${c}" class="${formCats.has(c) ? "on" : ""}" aria-pressed="${formCats.has(c)}">${i} ${c}</button>`).join("");
}
$("#chips").onclick = (e) => {
  const b = e.target.closest("[data-cat]"); if (!b) return;
  if (formCats.has(b.dataset.cat)) {
    if (formCats.size === 1) return toast("Select at least one category");
    formCats.delete(b.dataset.cat);
  } else {
    formCats.add(b.dataset.cat);
  }
  renderChips();
};

function currentMemberIds() {
  return state.memberRows.map((member) => member.user_id);
}

function renderGroupMemberFields(previousMembers = state.members) {
  const ids = currentMemberIds();
  const idSet = new Set(ids);
  let removedSplitMember = false;
  for (const id of [...splitAmong]) {
    if (!idSet.has(id)) {
      splitAmong.delete(id);
      formerSplitIds.add(id);
      removedSplitMember = true;
    }
  }
  if (removedSplitMember) splitTouched = false;
  for (const id of [...formerSplitIds]) {
    if (idSet.has(id)) {
      if (!splitTouched) splitAmong.add(id);
      formerSplitIds.delete(id);
    }
  }
  if (splitEveryone) splitAmong = new Set(ids);
  if (formPaidBy && !idSet.has(formPaidBy)) {
    formerPaidById = formPaidBy;
    formerPaidByName = previousMembers[formPaidBy] || "Former member";
    formPaidBy = "";
  }
  if (formerPaidById && idSet.has(formerPaidById) && !formPaidBy) {
    formPaidBy = formerPaidById;
    formerPaidById = "";
    formerPaidByName = "";
  }

  $("#paidBy").innerHTML = `<option value="">${formerPaidByName ? `Former payer: ${esc(formerPaidByName)} — choose a member` : "Choose a member"}</option>`
    + state.memberRows.map((member) => `<option value="${esc(member.user_id)}">${esc(member.display_name)}${member.user_id === state.user.id ? " (you)" : ""}</option>`).join("");
  $("#paidBy").value = idSet.has(formPaidBy) ? formPaidBy : "";
  $("#formerPaidByNote").hidden = !formerPaidByName;
  $("#splitChips").innerHTML = `<button type="button" data-split-everyone class="${splitEveryone ? "on" : ""}" aria-pressed="${splitEveryone}">Everyone</button>`
    + state.memberRows.map((member) => {
      const selected = splitAmong.has(member.user_id);
      return `<button type="button" data-split-member="${esc(member.user_id)}" class="${selected ? "on" : ""}" aria-pressed="${selected}">${esc(member.display_name)}${member.user_id === state.user.id ? " (you)" : ""}</button>`;
    }).join("");
  $("#formerSplitNote").hidden = !formerSplitIds.size;
  updateGroupFieldsVisibility();
}

function updateGroupFieldsVisibility() {
  $("#groupFields").hidden = !$("#tGroup").checked;
}

$("#paidBy").onchange = () => {
  formPaidBy = $("#paidBy").value;
  formerPaidById = "";
  formerPaidByName = "";
  $("#formerPaidByNote").hidden = true;
};
$("#splitChips").onclick = (event) => {
  const everyone = event.target.closest("[data-split-everyone]");
  const member = event.target.closest("[data-split-member]");
  if (!everyone && !member) return;
  if (everyone) {
    splitEveryone = !splitEveryone;
    splitAmong = splitEveryone ? new Set(currentMemberIds()) : new Set();
  } else {
    const id = member.dataset.splitMember;
    if (splitAmong.has(id)) splitAmong.delete(id);
    else splitAmong.add(id);
    const ids = currentMemberIds();
    splitEveryone = ids.length > 0 && ids.every((memberId) => splitAmong.has(memberId));
  }
  splitTouched = true;
  formerSplitIds.clear();
  renderGroupMemberFields();
};
$("#tGroup").onchange = updateGroupFieldsVisibility;
$("#tPersonal").onchange = updateGroupFieldsVisibility;

function openSheet(exp) {
  state.editing = exp ? exp.id : null;
  $("#sheetTitle").textContent = exp ? "Edit expense" : "Add expense";
  $("#fAmount").value = exp ? exp.amount : "";
  $("#fCause").value = exp ? exp.cause : "";
  $("#fLoc").value = exp?.location || "";
  const allowedCategories = new Set(CATS.map(([category]) => category));
  formCats = new Set(exp && Array.isArray(exp.categories)
    ? exp.categories.filter((category) => allowedCategories.has(category))
    : ["Fuel"]);
  if (!formCats.size) formCats.add("Fuel");
  const type = exp ? exp.type : state.tab;
  const memberIds = currentMemberIds();
  const memberIdSet = new Set(memberIds);
  const savedPayer = exp?.paid_by || state.user.id;
  formPaidBy = memberIdSet.has(savedPayer) ? savedPayer : "";
  formerPaidById = formPaidBy ? "" : savedPayer;
  formerPaidByName = formPaidBy ? "" : (state.members[savedPayer] || "Former member");
  formerSplitIds = new Set();
  splitTouched = false;
  if (exp?.type === "group" && Array.isArray(exp.split_among)) {
    splitAmong = new Set(exp.split_among.filter((id) => memberIdSet.has(id)));
    formerSplitIds = new Set(exp.split_among.filter((id) => !memberIdSet.has(id)));
    splitEveryone = !formerSplitIds.size && memberIds.length > 0
      && memberIds.every((id) => splitAmong.has(id));
  } else {
    splitAmong = new Set(memberIds);
    splitEveryone = true;
  }
  const lockType = !!exp && exp.type === "group";
  $("#tGroup").checked = type === "group"; $("#tPersonal").checked = type === "personal";
  $("#tGroup").disabled = lockType; $("#tPersonal").disabled = lockType;
  $("#groupEditNote").hidden = !lockType;
  renderChips();
  renderGroupMemberFields();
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
  if (!formCats.size) return toast("Select at least one category");
  const amountText = $("#fAmount").value.trim();
  const amountMatch = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amountText);
  if (!amountMatch) return toast("Enter a valid amount");
  const amountPaise = Number(amountMatch[1]) * 100 + Number((amountMatch[2] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) return toast("Enter a valid amount");
  const type = document.querySelector("input[name=ftype]:checked").value;
  const row = {
    amount: paiseDecimal(amountPaise),
    cause: $("#fCause").value.trim(),
    categories: Array.from(formCats),
    type,
    location: $("#fLoc").value.trim() || null,
  };
  if (type === "group") {
    const memberIds = [...new Set(currentMemberIds())];
    const memberIdSet = new Set(memberIds);
    if (!memberIdSet.has(formPaidBy)) return toast("Choose a current member who paid");
    if (formerPaidById) return toast("Choose a current member to replace the former payer");
    if (formerSplitIds.size) return toast("Choose a current-member split to replace former participants");
    const participants = [...new Set([...splitAmong].filter((id) => memberIdSet.has(id)))];
    if (!participants.length) return toast("Select at least one person to split this expense");
    row.paid_by = formPaidBy;
    row.split_among = participants.length === memberIds.length
      && memberIds.every((id) => participants.includes(id))
      ? null
      : participants;
  }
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

function wrapCategoryLines(ctx, categories, maxW) {
  const lines = [];
  let line = "";
  (Array.isArray(categories) ? categories : []).forEach((category) => {
    const item = `${icon(category)} ${category}`;
    const next = line ? `${line} + ${item}` : item;
    if (line && ctx.measureText(next).width > maxW) {
      lines.push(line + " +");
      line = item;
    } else {
      line = next;
    }
  });
  if (line) lines.push(line);
  return lines;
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
    ctx.fillText(`Group total ${inrPaise(s.total)}  ·  ${s.n} people in the split`, P, y); y += 36;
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
      ctx.font = "16px system-ui,sans-serif";
      const whatWidth = (showPayer ? X.by : X.amt - 120) - X.what - 12;
      const whatLines = wrapCategoryLines(ctx, e.categories, whatWidth);
      if (showPayer && Array.isArray(e.split_among)) whatLines.push(splitSummaryText(e));
      if (e.deleteInfo?.status === "pending") whatLines.push("(delete pending)");
      if (e.cause) whatLines.push(fit(ctx, e.cause, whatWidth));
      if (e.location) whatLines.push("📍");
      const payerLines = showPayer
        ? [state.members[e.paid_by] || "Former member",
          ...(e.user_id !== e.paid_by ? [`(added by ${state.members[e.user_id] || "Former member"})`] : [])]
        : [];
      const rowHeight = Math.max(RH, 20 + whatLines.length * 20, 14 + payerLines.length * 20);
      ctx.fillStyle = i % 2 ? "#f8fbff" : "#ffffff"; ctx.fillRect(P, y, W - 2 * P, rowHeight);
      ctx.fillStyle = C.muted; ctx.font = "15px system-ui,sans-serif";
      ctx.fillText(`${dFmt(e.created_at)} ${tFmt(e.created_at)}`, X.when, y + 14);
      ctx.fillStyle = C.ink; ctx.font = "16px system-ui,sans-serif";
      whatLines.forEach((line, lineIndex) => {
        ctx.fillStyle = line.startsWith("Split:") || line === "(delete pending)" ? C.muted : C.ink;
        ctx.fillText(line, X.what, y + 8 + lineIndex * 20);
      });
      if (showPayer) {
        ctx.fillStyle = C.muted;
        payerLines.forEach((line, lineIndex) => ctx.fillText(fit(ctx, line, 290), X.by, y + 13 + lineIndex * 20));
      }
      ctx.fillStyle = C.ink; ctx.font = "bold 17px system-ui,sans-serif";
      ctx.textAlign = "right"; ctx.fillText(inrPaise(toPaise(e.amount)), X.amt, y + 13); ctx.textAlign = "left";
      y += rowHeight;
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
      const entries = list.filter((e) => e.paid_by === r.id);
      const balance = r.bal > 0 ? `gets back ${inrPaise(r.bal)}` : r.bal < 0 ? `owes ${inrPaise(-r.bal)}` : "settled";
      ctx.fillStyle = C.ink; ctx.font = "bold 20px system-ui,sans-serif";
      ctx.fillText(fit(ctx, `${r.name}${r.id === state.user.id ? " (you)" : ""} · Paid ${inrPaise(r.paid)} · ${balance}`, W - 2 * P), P, y);
      y += 30;
      if (entries.length) drawTable(entries, true, "SUBTOTAL");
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
  if (!probe) return toast("Could not create the backup image");
  const H = drawBackup(probe);
  const c = document.createElement("canvas");
  const dpr = 2; c.width = 1000 * dpr; c.height = H * dpr;
  const ctx = c.getContext("2d");
  if (!ctx) return toast("Could not create the backup image");
  ctx.scale(dpr, dpr);
  drawBackup(ctx);
  c.toBlob((blob) => {
    if (!blob) return toast("Could not create the backup image");
    const stem = String(state.trip.name).trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").replace(/\s+/g, "-") || "trip";
    const filename = `${stem}-${state.tab}-${new Date().toISOString().slice(0, 10)}.png`;
    downloadBlob(blob, filename);
    toast("PNG downloaded; check your Downloads.");
  }, "image/png");
};

init();
