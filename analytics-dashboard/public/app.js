const state = {
  page: "overview",
  period: "today",
  event: "all",
  start: "",
  end: "",
  dashboard: null,
  liveTimer: null,
  paymentTimer: null,
};

const $ = (selector, parent = document) => parent.querySelector(selector);
const $$ = (selector, parent = document) => [...parent.querySelectorAll(selector)];
const labels = {
  overview: ["Overview", "A clear view of player activity, event rewards, and payouts."],
  mystery: ["Mystery Event", "Daily event performance, player rankings, and rewards."],
  world_pass: ["World Pass Event", "Challenge entries, tier performance, and rewards."],
  activity: ["Live activity", "A live feed of player actions from both events."],
  payments: ["Payments", "Event reward transactions and payment status."],
  staff: ["Staff & salary", "Team profiles, player history, and monthly salary tracking."],
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

function number(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(value || 0));
}

function decimal(value, digits = 2) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(Number(value || 0));
}

function dateLabel(value, options = {}) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", ...options,
  }).format(date);
}

function avatar(user, size = "") {
  const name = user.display_name || user.displayName || user.username || user.user_id || user.id || "?";
  const first = escapeHtml(name.trim().slice(0, 1).toUpperCase() || "?");
  const src = user.avatar_url || user.avatarUrl;
  if (!src) return `<span class="avatar avatar-fallback ${size}" aria-hidden="true">${first}</span>`;
  return `<img class="avatar ${size}" data-avatar src="${escapeHtml(src)}" alt="${escapeHtml(name)}" loading="lazy">`;
}

function playerCell(player, rank = null) {
  const id = player.user_id || player.userId || "";
  const name = player.display_name || player.displayName || player.username || id || "Unknown player";
  const rankMarkup = rank == null ? "" : `<span class="rank ${rank === 1 ? "first" : ""}">${String(rank).padStart(2, "0")}</span>`;
  return `<div class="ranked-player" data-player="${escapeHtml(id)}">${rankMarkup}${avatar(player)}<span><button class="player-name-button" data-player="${escapeHtml(id)}">${escapeHtml(name)}</button><small class="player-id">${escapeHtml(id)}</small></span></div>`;
}

function initAvatars(root = document) {
  $$('img[data-avatar]', root).forEach(image => {
    image.addEventListener("error", () => {
      const fallback = document.createElement("span");
      fallback.className = "avatar avatar-fallback";
      fallback.textContent = (image.alt || "?").slice(0, 1).toUpperCase();
      image.replaceWith(fallback);
    }, { once: true });
  });
}

function toast(message, isError = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", isError);
  element.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove("show"), 3200);
}

function setNotice(message, isError = false) {
  const element = $("#notice");
  element.textContent = message || "";
  element.hidden = !message;
  element.classList.toggle("error", isError);
}

async function api(url, options = {}, allowPrompt = true) {
  const headers = new Headers(options.headers || {});
  headers.set("Content-Type", "application/json");
  const key = localStorage.getItem("wac.analytics.key");
  if (key) headers.set("x-analytics-key", key);
  const response = await fetch(url, { ...options, headers, cache: "no-store" });
  if (response.status === 401 && allowPrompt) {
    const entered = window.prompt("Enter the WAC Analytics access key:");
    if (entered) {
      localStorage.setItem("wac.analytics.key", entered);
      return api(url, options, false);
    }
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

function filterQuery(eventOverride) {
  const params = new URLSearchParams({ period: state.period, event: eventOverride || state.event });
  if (state.period === "custom") {
    params.set("start", state.start);
    params.set("end", state.end);
  }
  return params.toString();
}

function setConnection(message, status) {
  $("#connection-status").textContent = message;
  const card = $(".connection-card");
  card.classList.toggle("connected", status === "ok");
  card.classList.toggle("error", status === "error");
}

function renderLeaderboard(target, rows, full = false) {
  const body = $(target);
  if (!rows?.length) {
    body.innerHTML = `<tr><td class="table-empty" colspan="${full ? 6 : 5}">No player activity recorded for this period yet.</td></tr>`;
    return;
  }
  body.innerHTML = rows.map((row, index) => {
    const accuracy = row.answered ? `${Math.round(Number(row.wins) / Number(row.answered) * 100)}%` : "—";
    const lastPlayed = row.last_played ? dateLabel(row.last_played, { hour: undefined, minute: undefined }) : "—";
    return `<tr>
      <td>${playerCell(row, index + 1)}</td>
      <td>${number(row.attempts)}</td><td>${number(row.wins)}</td><td>${accuracy}</td>
      ${full ? `<td class="muted-cell">${escapeHtml(lastPlayed)}</td>` : ""}
      <td class="align-right mora-cell">${number(row.mora)}</td>
    </tr>`;
  }).join("");
  initAvatars(body);
}

function renderTrend(rows) {
  const chart = $("#trend-chart");
  if (!rows?.length || rows.every(row => Number(row.attempts) === 0)) {
    chart.innerHTML = `<div class="empty-chart">No attempts recorded in this period.</div>`;
    return;
  }
  const max = Math.max(1, ...rows.map(row => Number(row.attempts)));
  const formatDay = value => {
    const d = new Date(`${value}T12:00:00+05:30`);
    return new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }).format(d);
  };
  chart.style.gridTemplateColumns = `repeat(${rows.length}, minmax(0, 1fr))`;
  chart.innerHTML = rows.map(row => {
    const attempts = Number(row.attempts);
    const correct = Number(row.wins);
    const attemptHeight = Math.max(2, attempts / max * 100);
    const correctHeight = Math.max(2, correct / max * 100);
    return `<div class="trend-day" title="${escapeHtml(formatDay(row.day))}: ${attempts} attempts, ${correct} correct">
      <div class="trend-bars"><i class="trend-bar attempts" style="height:${attemptHeight}%"></i><i class="trend-bar correct" style="height:${correctHeight}%"></i></div>
      <span class="trend-day-label">${escapeHtml(formatDay(row.day))}</span>
    </div>`;
  }).join("");
}

function renderEventMix(mystery, pass) {
  const target = $("#event-mix");
  const values = [
    { label: "Mystery Event", value: Number(mystery.summary?.attempts || 0), cls: "" },
    { label: "World Pass", value: Number(pass.summary?.attempts || 0), cls: "pass" },
  ];
  const total = values.reduce((sum, item) => sum + item.value, 0);
  if (!total) {
    target.innerHTML = `<div class="event-mix-empty">No event activity in this period.</div>`;
    return;
  }
  target.innerHTML = values.map(item => `<div>
    <div class="mix-row-top"><span>${item.label}</span><span>${number(item.value)} <small>· ${Math.round(item.value / total * 100)}%</small></span></div>
    <div class="mix-track"><div class="mix-fill ${item.cls}" style="width:${item.value / total * 100}%"></div></div>
  </div>`).join("");
}

function renderActivity(target, rows, compact = false) {
  const root = $(target);
  if (!rows?.length) {
    root.innerHTML = `<div class="activity-empty">No activity logged in this period.</div>`;
    return;
  }
  root.innerHTML = rows.map(row => {
    const who = row.display_name || row.username || row.user_id || "System";
    const details = typeof row.details === "string" ? JSON.parse(row.details || "{}") : (row.details || {});
    const detailText = Object.entries(details).filter(([, value]) => value != null && value !== "")
      .map(([key, value]) => `${key.replace(/([A-Z])/g, " $1")}: ${String(value)}`).join(" · ");
    const activity = row.activity || "Activity";
    const colorTag = row.event_type === "world_pass" ? "World Pass" : row.event_type === "mystery" ? "Mystery" : "System";
    return `<article class="activity-item">
      ${row.avatar_url ? avatar(row) : `<span class="activity-symbol">${row.event_type === "world_pass" ? "◇" : "✧"}</span>`}
      <div class="activity-copy"><div class="activity-line"><strong>${escapeHtml(who)}</strong> ${escapeHtml(activity.toLowerCase())}</div>
      ${detailText ? `<div class="activity-detail" title="${escapeHtml(detailText)}">${escapeHtml(detailText)}</div>` : ""}
      <div class="activity-meta"><span class="activity-tag">${colorTag}</span><span>·</span><time>${escapeHtml(dateLabel(row.occurred_at))}</time></div></div>
    </article>`;
  }).join("");
  initAvatars(root);
  if (compact) root.classList.add("compact");
}

function paintDashboard(data, mix, legacy = { inventory: [], winners: [] }) {
  state.dashboard = data;
  $("#stat-attempts").textContent = number(data.summary.attempts);
  $("#stat-players").textContent = number(data.summary.players);
  $("#stat-correct").textContent = number(data.summary.correct);
  $("#stat-accuracy").textContent = `${decimal(data.summary.accuracy, 1)}%`;
  $("#stat-mora").textContent = number(data.summary.mora);
  renderTrend(data.trend);
  renderEventMix(mix.mystery, mix.worldPass);
  renderLeaderboard("#overview-leaderboard", data.leaderboard.slice(0, 5));
  renderActivity("#overview-activity", data.activity, true);
  renderLeaderboard("#mystery-leaderboard", state.page === "mystery" ? data.leaderboard : [], true);
  renderLeaderboard("#pass-leaderboard", state.page === "world_pass" ? data.leaderboard : [], true);
  renderPassLegacy(legacy);
  updateEventPage("mystery", mix.mystery);
  updateEventPage("world_pass", mix.worldPass);
  const currentPageName = labels[state.page]?.[0] || "Overview";
  $("#last-updated").textContent = `Updated ${dateLabel(new Date(), { year: undefined })}`;
  $("#breadcrumb-page").textContent = currentPageName;
  setConnection("Connected to Supabase", "ok");
  setNotice("");
}

function renderPassLegacy(data) {
  const inventoryBody = $("#pass-inventory-table");
  const winnerBody = $("#pass-winner-table");
  if (!inventoryBody || !winnerBody) return;
  const inventory = data.inventory || [];
  const tiers = ["explorer", "voyager", "pathfinder", "discoverer", "celestial"];
  inventoryBody.innerHTML = inventory.length ? inventory.map(player => {
    const counts = typeof player.lifetime === "string" ? JSON.parse(player.lifetime || "{}") : (player.lifetime || {});
    return `<tr><td>${playerCell(player)}</td>${tiers.map(tier => `<td>${number(counts[tier])}</td>`).join("")}<td class="align-right mora-cell">${number(player.total_lifetime)}${player.lifetime_estimated ? "*" : ""}</td></tr>`;
  }).join("") : `<tr><td class="table-empty" colspan="7">No lifetime pass snapshot has been imported.</td></tr>`;
  winnerBody.innerHTML = data.winners?.length ? data.winners.map((player, index) => `<tr><td>${playerCell(player, index + 1)}</td><td class="align-right">${number(player.wins_total)}</td></tr>`).join("") : `<tr><td class="table-empty" colspan="2">No lifetime win snapshot has been imported.</td></tr>`;
  initAvatars(inventoryBody);
  initAvatars(winnerBody);
}

function updateEventPage(event, data) {
  if (!data) return;
  const prefix = event === "mystery" ? "mystery" : "pass";
  const summary = data.summary;
  $(`#${prefix}-total`).textContent = number(summary.attempts);
  $(`#${prefix}-wins`).textContent = number(summary.correct);
  $(`#${prefix}-players`).textContent = number(summary.players);
  $(`#${prefix}-accuracy`).textContent = `${decimal(summary.accuracy, 1)}%`;
  $(`#${prefix}-mora`).textContent = number(summary.mora);
  $(`#${prefix}-range-tag`).textContent = state.period.replaceAll("_", " ").toUpperCase();
  if (state.page === event) renderLeaderboard(`#${prefix}-leaderboard`, data.leaderboard, true);
}

function showPage(page) {
  state.page = page;
  $$(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.page === page));
  $$(".page-view").forEach(view => view.classList.toggle("active", view.id === `page-${page}`));
  const [title, subtitle] = labels[page] || labels.overview;
  $("#page-title").textContent = title;
  $("#page-subtitle").textContent = subtitle;
  $("#breadcrumb-page").textContent = title;
  $("#event-filter").value = page === "mystery" ? "mystery" : page === "world_pass" ? "world_pass" : state.event;
  $("#event-filter").disabled = ["mystery", "world_pass"].includes(page);
  clearInterval(state.liveTimer);
  if (page === "activity") {
    loadActivity().catch(error => setNotice(error.message, true));
    state.liveTimer = setInterval(() => loadActivity().catch(() => {}), 5000);
  }
  if (page === "payments") loadPayments().catch(error => setNotice(error.message, true));
  if (page === "staff") loadStaff().catch(error => setNotice(error.message, true));
  if (["overview", "mystery", "world_pass"].includes(page)) loadDashboard().catch(error => setNotice(error.message, true));
}

async function loadDashboard() {
  const pageEvent = state.page === "mystery" || state.page === "world_pass" ? state.page : state.event;
  const dashboardQuery = filterQuery(pageEvent);
  const [data, mystery, worldPass, legacy] = await Promise.all([
    api(`/api/dashboard?${dashboardQuery}`),
    api(`/api/dashboard?${filterQuery("mystery")}`),
    api(`/api/dashboard?${filterQuery("world_pass")}`),
    api("/api/world-pass-legacy").catch(() => ({ inventory: [], winners: [] })),
  ]);
  paintDashboard(data, { mystery, worldPass }, legacy);
}

async function loadActivity() {
  const result = await api(`/api/activity?${filterQuery(state.event)}&limit=150`);
  renderActivity("#live-activity", result.activity);
  setConnection("Connected · live updates", "ok");
}

function statusPill(status) {
  const safe = String(status || "unpaid").toLowerCase();
  return `<span class="status-pill status-${escapeHtml(safe)}">${escapeHtml(safe)}</span>`;
}

async function loadPayments() {
  const params = new URLSearchParams(filterQuery(state.event));
  params.set("status", $("#payment-status").value);
  params.set("q", $("#payment-search").value.trim());
  const result = await api(`/api/payments?${params}`);
  $("#payment-count").textContent = number(result.summary.count);
  $("#payment-paid").textContent = number(result.summary.paid);
  $("#payment-pending").textContent = number(result.summary.pending);
  const body = $("#payments-table");
  if (!result.payments.length) {
    body.innerHTML = `<tr><td class="table-empty" colspan="6">No payment records found in this period.</td></tr>`;
    return;
  }
  body.innerHTML = result.payments.map(payment => `<tr>
    <td>${playerCell({ user_id: payment.winner_id, display_name: payment.display_name, username: payment.username, avatar_url: payment.avatar_url })}</td>
    <td>${escapeHtml(payment.event_name)}</td><td class="muted-cell">${escapeHtml(payment.transaction_id)}</td>
    <td class="muted-cell">${escapeHtml(dateLabel(payment.created_at))}</td><td>${statusPill(payment.status)}${payment.paid_at ? `<small class="player-id">${escapeHtml(payment.paid_by || "Staff")} · ${escapeHtml(dateLabel(payment.paid_at))}</small>` : ""}</td>
    <td class="align-right mora-cell">${number(payment.reward)} Mora</td>
  </tr>`).join("");
  initAvatars(body);
}

async function loadStaff() {
  const result = await api("/api/staff");
  $("#monthly-payroll").textContent = Object.entries(result.totals.monthly_payroll || {})
    .map(([currency, amount]) => `${decimal(amount)} ${currency}`).join(" · ") || "0";
  $("#staff-count").textContent = number(result.totals.active_staff);
  const grid = $("#staff-grid");
  $("#staff-empty").hidden = result.staff.length > 0;
  if (!result.staff.length) { grid.innerHTML = ""; return; }
  grid.innerHTML = result.staff.map(member => `<article class="staff-card" data-staff="${escapeHtml(member.user_id)}">
    <div class="staff-card-top">${avatar(member)}<div class="staff-identity"><strong>${escapeHtml(member.display_name)}</strong><small>${escapeHtml(member.username)} · ${escapeHtml(member.user_id)}</small></div><span class="staff-status">${member.active ? "Active" : "Inactive"}</span></div>
    <div class="staff-metrics"><div><span>PLAY ATTEMPTS</span><b>${number(member.attempts)}</b></div><div><span>CORRECT ANSWERS</span><b>${number(member.wins)}</b></div><div><span>MORA EARNED</span><b>${number(member.mora)}</b></div></div>
    <div class="salary-edit-row"><label><span>MONTHLY SALARY</span><input class="salary-input" data-salary value="${escapeHtml(member.monthly_salary)}" type="number" min="0" step="0.01"></label><select class="salary-currency" data-currency aria-label="Salary currency">${["INR","USD","EUR","GBP"].map(value => `<option ${member.currency === value ? "selected" : ""}>${value}</option>`).join("")}</select></div>
    <div class="salary-history"><span>This month: ${escapeHtml(member.salary_status || "not recorded")}</span><span>${decimal(member.paid_this_month)} ${escapeHtml(member.currency)} paid</span></div>
    <div class="staff-card-actions"><button class="button button-quiet" data-save-staff="${escapeHtml(member.user_id)}">Save salary</button><button class="button button-primary" data-record-salary="${escapeHtml(member.user_id)}" data-name="${escapeHtml(member.display_name)}" data-salary-value="${escapeHtml(member.monthly_salary)}" data-currency-value="${escapeHtml(member.currency)}">Record payment</button></div>
  </article>`).join("");
  initAvatars(grid);
}

function openSalaryModal(button) {
  const form = $("#salary-form");
  const now = new Date();
  form.elements.periodMonth.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  form.elements.userId.value = button.dataset.recordSalary;
  form.elements.amount.value = button.dataset.salaryValue || "0";
  form.elements.namedItem("currency").value = button.dataset.currencyValue || "INR";
  $("#salary-member-label").textContent = `Monthly payment for ${button.dataset.name || "staff member"}.`;
  $("#salary-error").hidden = true;
  $("#salary-modal").showModal();
}

async function openPlayer(userId) {
  if (!userId) return;
  const root = $("#player-detail");
  root.innerHTML = `<div class="activity-empty">Loading player profile…</div>`;
  $("#player-modal").showModal();
  try {
    const result = await api(`/api/players/${encodeURIComponent(userId)}`);
    const player = result.player;
    const summary = result.summary;
    root.innerHTML = `<div class="player-detail-head">${avatar(player)}<div><h2>${escapeHtml(player.display_name)}</h2><p>${escapeHtml(player.username)} · ${escapeHtml(player.user_id)}</p></div></div>
      <div class="player-detail-stats"><div class="player-detail-stat"><span>ATTEMPTS</span><b>${number(summary.attempts)}</b></div><div class="player-detail-stat"><span>CORRECT</span><b>${number(summary.wins)}</b></div><div class="player-detail-stat"><span>MORA REWARDED</span><b>${number(summary.mora)}</b></div></div>
      <div class="player-detail-section"><h3>Recent event attempts</h3>${result.attempts.length ? result.attempts.slice(0, 8).map(item => `<div class="detail-row"><span>${escapeHtml(item.event_name)} · ${escapeHtml(item.category || "Event")}</span><strong>${item.is_correct ? "Correct" : item.is_correct === false ? "Incorrect" : "Open"} · ${number(item.reward)} Mora</strong></div>`).join("") : `<div class="activity-empty">No event attempts collected yet.</div>`}</div>
      <div class="player-detail-section"><h3>Recent event payments</h3>${result.payments.length ? result.payments.slice(0, 6).map(item => `<div class="detail-row"><span>${escapeHtml(item.event_name)} · ${escapeHtml(dateLabel(item.created_at))}</span><strong>${number(item.reward)} Mora · ${escapeHtml(item.status)}</strong></div>`).join("") : `<div class="activity-empty">No event payments recorded yet.</div>`}</div>`;
    initAvatars(root);
  } catch (error) {
    root.innerHTML = `<div class="activity-empty">${escapeHtml(error.message)}</div>`;
  }
}

function openModal(id) { const modal = document.getElementById(id); if (modal && !modal.open) modal.showModal(); }
function closeModal(id) { document.getElementById(id)?.close(); }

function updatePeriodControls() {
  $("#period-filter").value = state.period;
  $("#custom-range").hidden = state.period !== "custom";
  if (state.start) $("#start-date").value = state.start;
  if (state.end) $("#end-date").value = state.end;
}

async function refresh() {
  try {
    if (["overview", "mystery", "world_pass"].includes(state.page)) await loadDashboard();
    if (state.page === "activity") await loadActivity();
    if (state.page === "payments") await loadPayments();
    if (state.page === "staff") await loadStaff();
  } catch (error) {
    setConnection("Connection issue", "error");
    setNotice(error.message, true);
  }
}

document.addEventListener("click", event => {
  const nav = event.target.closest("[data-page]");
  if (nav) return showPage(nav.dataset.page);
  const goto = event.target.closest("[data-goto]");
  if (goto) return showPage(goto.dataset.goto);
  const close = event.target.closest("[data-close]");
  if (close) return closeModal(close.dataset.close);
  const add = event.target.closest("[data-action='add-staff']");
  if (add) return openModal("staff-modal");
  const saveStaff = event.target.closest("[data-save-staff]");
  if (saveStaff) {
    const card = saveStaff.closest(".staff-card");
    api(`/api/staff/${encodeURIComponent(saveStaff.dataset.saveStaff)}`, {
      method: "PATCH", body: JSON.stringify({ monthlySalary: card.querySelector("[data-salary]").value, currency: card.querySelector("[data-currency]").value }),
    }).then(() => { toast("Salary updated."); loadStaff(); }).catch(error => toast(error.message, true));
  }
  const record = event.target.closest("[data-record-salary]");
  if (record) openSalaryModal(record);
  const player = event.target.closest("[data-player]");
  if (player) openPlayer(player.dataset.player);
});

$("#period-filter").addEventListener("change", event => {
  state.period = event.target.value;
  updatePeriodControls();
  if (state.period !== "custom") refresh();
});
$("#apply-range").addEventListener("click", () => {
  state.start = $("#start-date").value;
  state.end = $("#end-date").value;
  if (!state.start || !state.end || state.end < state.start) return toast("Choose a valid start and end date.", true);
  refresh();
});
$("#event-filter").addEventListener("change", event => {
  state.event = event.target.value;
  if (state.page === "mystery" || state.page === "world_pass") state.event = event.target.value;
  refresh();
});
$("#refresh-button").addEventListener("click", refresh);
$("#payment-status").addEventListener("change", () => loadPayments().catch(error => setNotice(error.message, true)));
$("#payment-search").addEventListener("input", () => {
  clearTimeout(state.paymentTimer);
  state.paymentTimer = setTimeout(() => loadPayments().catch(error => setNotice(error.message, true)), 250);
});
$("#add-staff").addEventListener("click", () => openModal("staff-modal"));
$("#sync-players").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.innerHTML = "Syncing…";
  try {
    const result = await api("/api/players/sync", { method: "POST", body: "{}" });
    toast(`Synced ${number(result.synced)} Discord profiles.`);
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
    button.innerHTML = "⇧ <span>Sync server players</span>";
  }
});

$("#staff-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = $("#staff-error");
  const submit = form.querySelector("[type='submit']");
  errorBox.hidden = true;
  submit.disabled = true;
  submit.textContent = "Fetching Discord profile…";
  try {
    const data = Object.fromEntries(new FormData(form));
    data.monthlySalary = Number(data.monthlySalary || 0);
    await api("/api/staff", { method: "POST", body: JSON.stringify(data) });
    closeModal("staff-modal");
    form.reset();
    toast("Discord profile linked and staff member added.");
    await loadStaff();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = "Fetch profile & add";
  }
});

$("#salary-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = $("#salary-error");
  const submit = form.querySelector("[type='submit']");
  errorBox.hidden = true;
  submit.disabled = true;
  try {
    const data = Object.fromEntries(new FormData(form));
    data.amount = Number(data.amount);
    data.paidBy = "Analytics dashboard";
    data.currency = form.elements.namedItem("currency").value || "INR";
    await api(`/api/staff/${encodeURIComponent(data.userId)}/payments`, { method: "POST", body: JSON.stringify(data) });
    closeModal("salary-modal");
    toast("Salary record saved.");
    await loadStaff();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

document.addEventListener("keydown", event => { if (event.key === "Escape") $$("dialog[open]").forEach(dialog => dialog.close()); });

async function boot() {
  updatePeriodControls();
  try {
    await loadDashboard();
    if (state.page === "overview") {
      const event = $("#event-filter").value;
      if (event !== "all") state.event = event;
    }
  } catch (error) {
    setConnection("Needs setup", "error");
    setNotice(error.message, true);
  }
}

boot();
