"use strict";

/* =====================================================================
   Work Tracker
   - Work items with steps, estimates, and timestamps on every check-off
   - Start Day (pick a plan) / End Day (summary + score)
   - Everything is saved in your browser with localStorage
   ===================================================================== */

const STORAGE_KEY = "workTracker.v1";

/* =====================================================================
   SCORE
   This is the ONE place that decides the daily score. Change the math
   here and the whole app updates.

   Right now: score = (planned steps you finished / planned steps) x 100.
   Time estimates are NOT used, so they never count for or against you.

   `plan` is a list of { id, text, itemText, estimateMinutes, done, completedAt }
   ===================================================================== */
function calculateScore(plan) {
  if (!plan.length) return null;
  const completed = plan.filter((p) => p.done).length;
  return Math.round((completed / plan.length) * 100);
}

/* ---------------------------------------------------------------------
   State (saved) and UI state (not saved)
   --------------------------------------------------------------------- */
function defaultState() {
  return {
    items: [],        // [{ id, text, done, completedAt, estimateMinutes, steps: [...] }]
    currentDay: null, // { id, startedAt, plannedIds: [] } while a day is running
    history: [],      // finished day summaries, newest first
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    return { ...defaultState(), ...JSON.parse(raw) };
  } catch (err) {
    console.error("Could not load saved data:", err);
    return defaultState();
  }
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.error("Could not save data:", err);
  }
}

let state = loadState();

const ui = {
  view: "work",            // "work" | "plan" | "summary" | "history"
  editingId: null,         // id of the item or step being renamed
  planSelection: new Set(),
  summaryId: null,
  focusSelector: null,     // element to focus after the next render
};

/* ---------------------------------------------------------------------
   Small helpers
   --------------------------------------------------------------------- */
const $ = (selector) => document.querySelector(selector);

function uid(prefix) {
  return prefix + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function nowISO() {
  return new Date().toISOString();
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

// "2:14 PM" if it was today, otherwise "Mon, Dec 15, 2:14 PM"
function fmtStamp(iso) {
  const sameDay = new Date(iso).toDateString() === new Date().toDateString();
  return sameDay ? fmtTime(iso) : `${fmtDate(iso)}, ${fmtTime(iso)}`;
}

// 90 -> "1 h 30 min"
function fmtMinutes(min) {
  min = Math.round(min || 0);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

// 210 -> "3.5 h"
function fmtHours(min) {
  return `${Math.round(((min || 0) / 60) * 10) / 10} h`;
}

function minutesBetween(startISO, endISO) {
  return Math.max(0, Math.round((new Date(endISO) - new Date(startISO)) / 60000));
}

/* ---------------------------------------------------------------------
   Data helpers

   A "unit" is the smallest thing you can check off and plan:
   - each step, or
   - an item that has no steps (the item itself).
   --------------------------------------------------------------------- */
function getUnits() {
  const units = [];
  for (const item of state.items) {
    if (item.steps.length) {
      item.steps.forEach((step) => units.push({ unit: step, item }));
    } else {
      units.push({ unit: item, item });
    }
  }
  return units;
}

function findUnit(id) {
  return getUnits().find((u) => u.unit.id === id) || null;
}

function findItem(id) {
  return state.items.find((i) => i.id === id) || null;
}

// Finds an item OR a step by id.
function findAnything(id) {
  const item = findItem(id);
  if (item) return { item, step: null, target: item };
  for (const it of state.items) {
    const step = it.steps.find((s) => s.id === id);
    if (step) return { item: it, step, target: step };
  }
  return null;
}

function itemDone(item) {
  return item.steps.length ? item.steps.every((s) => s.done) : !!item.done;
}

function itemCompletedAt(item) {
  if (!itemDone(item)) return null;
  if (!item.steps.length) return item.completedAt;
  return item.steps.map((s) => s.completedAt).filter(Boolean).sort().pop() || null;
}

function itemEstimateMinutes(item) {
  return item.steps.length
    ? item.steps.reduce((sum, s) => sum + (s.estimateMinutes || 0), 0)
    : item.estimateMinutes || 0;
}

function snapUnit({ unit, item }) {
  return {
    id: unit.id,
    text: unit.text,
    itemText: item.text,
    estimateMinutes: unit.estimateMinutes || 0,
    done: !!unit.done,
    completedAt: unit.completedAt || null,
  };
}

function setUnitDone(unit, done) {
  if (!!unit.done === done) return;
  unit.done = done;
  unit.completedAt = done ? nowISO() : null; // the timestamp
}

/* ---------------------------------------------------------------------
   Actions that change data
   --------------------------------------------------------------------- */
function addItem(text) {
  state.items.push({
    id: uid("item"),
    text,
    done: false,
    completedAt: null,
    estimateMinutes: null,
    steps: [],
  });
  saveState();
}

function addStep(itemId, text) {
  const item = findItem(itemId);
  if (!item) return;
  const step = { id: uid("step"), text, done: false, completedAt: null, estimateMinutes: null };

  // The item stops being a single task once it has steps.
  if (!item.steps.length) {
    item.done = false;
    item.completedAt = null;
    if (state.currentDay) {
      state.currentDay.plannedIds = state.currentDay.plannedIds.map((id) => (id === item.id ? step.id : id));
    }
  }
  item.steps.push(step);
  saveState();
}

function toggleUnit(id, checked) {
  const found = findUnit(id);
  if (!found) return;
  setUnitDone(found.unit, checked);
  saveState();
}

// Checking an item with steps checks (or unchecks) all of its steps.
function toggleItem(id, checked) {
  const item = findItem(id);
  if (!item) return;
  if (item.steps.length) item.steps.forEach((s) => setUnitDone(s, checked));
  else setUnitDone(item, checked);
  saveState();
}

function setEstimate(id, rawValue) {
  const found = findUnit(id);
  if (!found) return;
  const n = parseInt(rawValue, 10);
  found.unit.estimateMinutes = Number.isFinite(n) && n > 0 ? n : null;
  saveState();
}

function saveEdit(id) {
  const input = document.querySelector(`[data-edit-input="${id}"]`);
  const text = input ? input.value.trim() : "";
  const found = findAnything(id);
  if (found && text) {
    found.target.text = text;
    saveState();
  }
  ui.editingId = null;
  render();
}

function deleteById(id) {
  const found = findAnything(id);
  if (!found) return;
  if (found.step) {
    found.item.steps = found.item.steps.filter((s) => s.id !== id);
  } else {
    const extra = found.item.steps.length ? ` and its ${found.item.steps.length} step(s)` : "";
    if (!confirm(`Delete "${found.item.text}"${extra}?`)) return;
    state.items = state.items.filter((i) => i.id !== id);
  }
  saveState();
  render();
}

function togglePlan(id) {
  const day = state.currentDay;
  if (!day) return;
  day.plannedIds = day.plannedIds.includes(id)
    ? day.plannedIds.filter((x) => x !== id)
    : [...day.plannedIds, id];
  saveState();
  render();
}

/* ---------------------------------------------------------------------
   Start Day / End Day
   --------------------------------------------------------------------- */
function confirmStartDay() {
  const units = getUnits();
  const ids = [...ui.planSelection].filter((id) => units.some((u) => u.unit.id === id));
  if (!ids.length) return;
  state.currentDay = { id: uid("day"), startedAt: nowISO(), plannedIds: ids };
  saveState();
  ui.view = "work";
  render();
}

function planStats(day) {
  const units = getUnits();
  const planned = day.plannedIds
    .map((id) => units.find((u) => u.unit.id === id))
    .filter(Boolean);
  const done = planned.filter((p) => p.unit.done);
  return {
    total: planned.length,
    done: done.length,
    plannedMinutes: planned.reduce((s, p) => s + (p.unit.estimateMinutes || 0), 0),
    completedMinutes: done.reduce((s, p) => s + (p.unit.estimateMinutes || 0), 0),
    missingEstimates: planned.filter((p) => !p.unit.estimateMinutes).length,
    score: calculateScore(planned.map(snapUnit)),
  };
}

function buildSummary(day, endedAt) {
  const units = getUnits();
  const plannedSet = new Set(day.plannedIds);
  const plannedUnits = day.plannedIds.map((id) => units.find((u) => u.unit.id === id)).filter(Boolean);
  const plan = plannedUnits.map(snapUnit);

  // Finished during this day, but not part of the plan
  const bonus = units
    .filter((u) => !plannedSet.has(u.unit.id) && u.unit.done && u.unit.completedAt && u.unit.completedAt >= day.startedAt)
    .map(snapUnit);

  const remaining = units.filter((u) => !u.unit.done).map(snapUnit);

  const progress = state.items.map((item) => {
    const total = item.steps.length || 1;
    const done = item.steps.length ? item.steps.filter((s) => s.done).length : item.done ? 1 : 0;
    return { text: item.text, done, total };
  });

  const sumMinutes = (list) => list.reduce((s, p) => s + p.estimateMinutes, 0);

  return {
    id: day.id,
    startedAt: day.startedAt,
    endedAt,
    score: calculateScore(plan),
    plan,
    bonus,
    remaining,
    progress,
    plannedMinutes: sumMinutes(plan),
    completedMinutes: sumMinutes(plan.filter((p) => p.done)),
  };
}

function endDay() {
  const day = state.currentDay;
  if (!day) return;
  if (!confirm("End your day and see your summary?")) return;
  const record = buildSummary(day, nowISO());
  state.history.unshift(record);
  state.currentDay = null;
  saveState();
  ui.summaryId = record.id;
  ui.view = "summary";
  render();
}

/* ---------------------------------------------------------------------
   Rendering: shared pieces
   --------------------------------------------------------------------- */
function ringHtml(score, extraClass = "") {
  const label = score === null || score === undefined ? "–" : score;
  const pct = score || 0;
  return `<div class="ring ${extraClass}" style="--pct:${pct}" role="img" aria-label="Score ${label}"><span>${label}</span></div>`;
}

function estInput(unit) {
  return `<label class="est"><input type="number" min="0" step="5" inputmode="numeric" placeholder="–"
    value="${unit.estimateMinutes ?? ""}" data-change="set-estimate" data-id="${unit.id}"
    aria-label="Estimated minutes"><span>min</span></label>`;
}

function editField(id, text) {
  return `<input type="text" class="edit-input" maxlength="200" value="${esc(text)}" data-edit-input="${id}">`;
}

function rowActions(id) {
  if (ui.editingId === id) {
    return `<button class="link-btn" data-action="save-edit" data-id="${id}">Save</button>
            <button class="link-btn" data-action="cancel-edit">Cancel</button>`;
  }
  return `<button class="link-btn" data-action="start-edit" data-id="${id}">Edit</button>
          <button class="link-btn danger" data-action="delete" data-id="${id}">Delete</button>`;
}

function planButton(id, done) {
  const day = state.currentDay;
  if (!day) return "";
  if (day.plannedIds.includes(id)) {
    return `<button class="chip on" data-action="toggle-plan" data-id="${id}" title="Remove from today's plan">In today's plan</button>`;
  }
  if (done) return "";
  return `<button class="chip" data-action="toggle-plan" data-id="${id}" title="Add to today's plan">Add to today</button>`;
}

function itemEstimateLabel(item) {
  if (!item.steps.length) return "";
  const total = itemEstimateMinutes(item);
  return total ? `Estimated ${fmtMinutes(total)}` : "No estimates yet";
}

function dayStatsHtml(day) {
  const s = planStats(day);
  return `
    <div class="stat"><span class="stat-num">${s.done} of ${s.total}</span><span class="stat-label">planned steps done</span></div>
    <div class="stat"><span class="stat-num">${fmtHours(s.plannedMinutes)}</span><span class="stat-label">estimated work today</span></div>
    <div class="stat"><span class="stat-num">${fmtHours(s.completedMinutes)}</span><span class="stat-label">of that finished</span></div>
    ${s.missingEstimates ? `<p class="hint">${s.missingEstimates} planned ${s.missingEstimates === 1 ? "step has" : "steps have"} no estimate, so ${s.missingEstimates === 1 ? "it counts" : "they count"} as 0 min.</p>` : ""}`;
}

function elapsedLabel(day) {
  return fmtMinutes(minutesBetween(day.startedAt, nowISO()));
}

/* ---------------------------------------------------------------------
   Rendering: Work view
   --------------------------------------------------------------------- */
function renderDayBar() {
  const day = state.currentDay;
  if (!day) {
    return `
      <section class="daybar idle">
        <div>
          <h2>Ready to work?</h2>
          <p class="muted">Start your day, pick what you plan to finish, and get a score when you end it.</p>
        </div>
        <button class="btn primary" data-action="open-plan">Start Day</button>
      </section>`;
  }
  const s = planStats(day);
  return `
    <section class="daybar daybar-live">
      ${ringHtml(s.score)}
      <div>
        <p class="live-label">Day in progress</p>
        <p class="muted">Started ${fmtTime(day.startedAt)}, <span id="elapsed">${elapsedLabel(day)}</span> so far</p>
      </div>
      <div class="end"><button class="btn dark" data-action="end-day">End Day</button></div>
      <div class="stats" id="day-stats">${dayStatsHtml(day)}</div>
    </section>`;
}

function renderStep(step) {
  const editing = ui.editingId === step.id;
  return `
    <li class="step ${step.done ? "is-done" : ""}">
      <input type="checkbox" data-change="toggle-unit" data-id="${step.id}" ${step.done ? "checked" : ""} aria-label="Mark step done">
      <div class="step-main">
        ${editing ? editField(step.id, step.text) : `<span class="label">${esc(step.text)}</span>`}
        ${step.done && step.completedAt ? `<span class="stamp">Checked off ${fmtStamp(step.completedAt)}</span>` : ""}
      </div>
      <div class="step-actions">
        ${estInput(step)}
        ${planButton(step.id, step.done)}
        ${rowActions(step.id)}
      </div>
    </li>`;
}

function renderItem(item) {
  const hasSteps = item.steps.length > 0;
  const done = itemDone(item);
  const doneCount = item.steps.filter((s) => s.done).length;
  const pct = hasSteps ? Math.round((doneCount / item.steps.length) * 100) : done ? 100 : 0;
  const editing = ui.editingId === item.id;
  const stamp = itemCompletedAt(item);

  return `
    <article class="item ${done ? "is-done" : ""}">
      <div class="item-head">
        <input type="checkbox" data-change="toggle-item" data-id="${item.id}" ${done ? "checked" : ""} aria-label="Mark work item done">
        <div class="item-title">
          ${editing ? editField(item.id, item.text) : `<h3>${esc(item.text)}</h3>`}
          <div class="meta">
            <span>${hasSteps ? `${doneCount} of ${item.steps.length} steps` : "No steps yet"}</span>
            ${hasSteps ? `<span data-item-est="${item.id}">${itemEstimateLabel(item)}</span>` : ""}
            ${stamp ? `<span class="stamp">Finished ${fmtStamp(stamp)}</span>` : ""}
          </div>
        </div>
        <div class="head-actions">
          ${hasSteps ? "" : estInput(item)}
          ${hasSteps ? "" : planButton(item.id, done)}
          ${rowActions(item.id)}
        </div>
      </div>
      <div class="progress" aria-hidden="true"><div class="progress-bar" style="width:${pct}%"></div></div>
      ${hasSteps ? `<ul class="steps">${item.steps.map(renderStep).join("")}</ul>` : ""}
      <form class="add-step" data-form="add-step" data-id="${item.id}">
        <input type="text" maxlength="200" placeholder="Add a step" data-step-input="${item.id}" autocomplete="off" aria-label="New step">
        <button class="btn small" type="submit">Add step</button>
      </form>
    </article>`;
}

function renderWork() {
  return `
    ${renderDayBar()}
    <form class="add-item" data-form="add-item">
      <input type="text" id="new-item" maxlength="200" placeholder="Add a piece of work, like “Write project proposal”" autocomplete="off" aria-label="New work item">
      <button class="btn primary" type="submit">Add work</button>
    </form>
    ${state.items.length
      ? state.items.map(renderItem).join("")
      : `<div class="empty"><h2>No work yet</h2><p>Add your first piece of work above, then break it into steps.</p></div>`}`;
}

/* ---------------------------------------------------------------------
   Rendering: Plan view (shown after pressing Start Day)
   --------------------------------------------------------------------- */
function renderPlanRow(u) {
  const id = u.unit.id;
  return `
    <li class="plan-row">
      <label class="pick">
        <input type="checkbox" data-change="plan-select" data-id="${id}" ${ui.planSelection.has(id) ? "checked" : ""}>
        <span>${esc(u.unit.text)}</span>
      </label>
      ${estInput(u.unit)}
    </li>`;
}

function renderPlan() {
  const units = getUnits().filter((u) => !u.unit.done);
  if (!units.length) {
    return `
      <div class="empty">
        <h2>Nothing to plan yet</h2>
        <p>Add some work or steps first, or uncheck something you want to do again.</p>
        <button class="btn" data-action="cancel-plan">Back to work</button>
      </div>`;
  }

  const groups = state.items
    .map((item) => ({ item, units: units.filter((u) => u.item.id === item.id) }))
    .filter((g) => g.units.length);

  return `
    <div class="plan-intro">
      <h2>Plan your day</h2>
      <p class="muted">Choose the steps you plan to finish today. Your score is the share of this plan you complete. You can add estimates here too.</p>
    </div>
    <div class="plan-tools">
      <button class="btn small" data-action="plan-all">Select all</button>
      <button class="btn small" data-action="plan-none">Clear</button>
    </div>
    ${groups.map((g) => `
      <section class="plan-group">
        ${g.item.steps.length ? `<h3>${esc(g.item.text)}</h3>` : ""}
        <ul class="plan-list">${g.units.map(renderPlanRow).join("")}</ul>
      </section>`).join("")}
    <div class="plan-footer">
      <div id="plan-total"></div>
      <div class="actions">
        <button class="btn" data-action="cancel-plan">Cancel</button>
        <button class="btn primary" id="confirm-start" data-action="confirm-start">Start Day</button>
      </div>
    </div>`;
}

function updatePlanTotal() {
  const el = $("#plan-total");
  if (!el) return;
  const picked = getUnits().filter((u) => ui.planSelection.has(u.unit.id));
  const minutes = picked.reduce((s, u) => s + (u.unit.estimateMinutes || 0), 0);
  const missing = picked.filter((u) => !u.unit.estimateMinutes).length;
  el.innerHTML = `<strong>${fmtHours(minutes)}</strong> <span class="muted">estimated, ${picked.length} selected${missing ? `, ${missing} without an estimate` : ""}</span>`;
  const btn = $("#confirm-start");
  if (btn) btn.disabled = picked.length === 0;
}

/* ---------------------------------------------------------------------
   Rendering: Summary and History
   --------------------------------------------------------------------- */
function scoreMessage(score) {
  if (score === null) return "No plan was set for this day.";
  if (score >= 90) return "Excellent day. You finished almost everything you planned.";
  if (score >= 70) return "Solid day. Most of your plan got done.";
  if (score >= 40) return "Good progress. Some of the plan is still waiting.";
  return "A slow day. Tomorrow starts fresh.";
}

function renderSummary(rec) {
  if (!rec) {
    return `<div class="empty"><h2>Summary not found</h2><button class="btn" data-action="nav" data-view="history">Back to history</button></div>`;
  }

  const planDone = rec.plan.filter((p) => p.done);
  const planMissed = rec.plan.filter((p) => !p.done);
  const timeline = [...planDone.map((p) => ({ ...p, planned: true })), ...rec.bonus.map((p) => ({ ...p, planned: false }))]
    .sort((a, b) => (a.completedAt || "").localeCompare(b.completedAt || ""));

  const leftGroups = {};
  rec.remaining.forEach((r) => {
    (leftGroups[r.itemText] = leftGroups[r.itemText] || []).push(r);
  });
  const leftMinutes = rec.remaining.reduce((s, r) => s + r.estimateMinutes, 0);

  return `
    <button class="link-btn back" data-action="nav" data-view="history">Back to history</button>

    <section class="summary-hero">
      ${ringHtml(rec.score, "huge")}
      <div class="headline">
        <h2>${fmtDate(rec.startedAt)}</h2>
        <p class="muted">${fmtTime(rec.startedAt)} to ${fmtTime(rec.endedAt)}, ${fmtMinutes(minutesBetween(rec.startedAt, rec.endedAt))} on the clock</p>
        <p style="margin-top:.6rem">${scoreMessage(rec.score)}</p>
        <div class="stats">
          <div class="stat"><span class="stat-num">${planDone.length} of ${rec.plan.length}</span><span class="stat-label">planned steps done</span></div>
          <div class="stat"><span class="stat-num">${fmtHours(rec.plannedMinutes)}</span><span class="stat-label">estimated work planned</span></div>
          <div class="stat"><span class="stat-num">${fmtHours(rec.completedMinutes)}</span><span class="stat-label">estimated work finished</span></div>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>Checked off today</h2>
      ${timeline.length ? `<ul class="rows">${timeline.map((t) => `
        <li>
          <span class="time">${t.completedAt ? fmtTime(t.completedAt) : ""}</span>
          <span class="what">${esc(t.text)}${t.itemText !== t.text ? `<span class="sub">${esc(t.itemText)}</span>` : ""}</span>
          ${t.planned ? "" : `<span class="tag">Not in plan</span>`}
        </li>`).join("")}</ul>` : `<p class="empty-line">Nothing was checked off.</p>`}
    </section>

    ${planMissed.length ? `
    <section class="section">
      <h2>Planned but not finished</h2>
      <ul class="rows">${planMissed.map((p) => `
        <li>
          <span class="what">${esc(p.text)}${p.itemText !== p.text ? `<span class="sub">${esc(p.itemText)}</span>` : ""}</span>
          <span class="right">${p.estimateMinutes ? fmtMinutes(p.estimateMinutes) : ""}</span>
        </li>`).join("")}</ul>
    </section>` : ""}

    <section class="section">
      <h2>Progress on each piece of work</h2>
      ${rec.progress.length ? rec.progress.map((p) => {
        const pct = Math.round((p.done / p.total) * 100);
        return `
        <div class="prog-row">
          <div class="top"><span>${esc(p.text)}</span><span class="muted">${p.done} of ${p.total}</span></div>
          <div class="progress" aria-hidden="true"><div class="progress-bar" style="width:${pct}%"></div></div>
        </div>`;
      }).join("") : `<p class="empty-line">No work items.</p>`}
    </section>

    <section class="section">
      <h2>What's left${leftMinutes ? `: about ${fmtHours(leftMinutes)} estimated` : ""}</h2>
      ${rec.remaining.length ? Object.entries(leftGroups).map(([itemText, list]) => `
        <div class="left-group">
          <h3>${esc(itemText)}</h3>
          <ul class="rows">${list.map((r) => `
            <li>
              <span class="what">${esc(r.text)}</span>
              <span class="right">${r.estimateMinutes ? fmtMinutes(r.estimateMinutes) : ""}</span>
            </li>`).join("")}</ul>
        </div>`).join("") : `<p class="empty-line">Everything is done. Nothing left.</p>`}
    </section>`;
}

function renderHistory() {
  if (!state.history.length) {
    return `<div class="empty"><h2>No finished days yet</h2><p>Your summaries and scores show up here after you press End Day.</p></div>`;
  }
  return `<ul class="history-list">${state.history.map((rec) => {
    const done = rec.plan.filter((p) => p.done).length;
    return `
      <li>
        <button class="history-btn" data-action="open-summary" data-id="${rec.id}">
          ${ringHtml(rec.score)}
          <div class="info">
            <strong>${fmtDate(rec.startedAt)}</strong>
            <span>${done} of ${rec.plan.length} planned steps, ${fmtMinutes(minutesBetween(rec.startedAt, rec.endedAt))} on the clock</span>
          </div>
        </button>
      </li>`;
  }).join("")}</ul>`;
}

/* ---------------------------------------------------------------------
   Main render
   --------------------------------------------------------------------- */
function render() {
  let html = "";
  switch (ui.view) {
    case "plan": html = renderPlan(); break;
    case "summary": html = renderSummary(state.history.find((h) => h.id === ui.summaryId)); break;
    case "history": html = renderHistory(); break;
    default: html = renderWork();
  }
  $("#app").innerHTML = html;

  const activeTab = ui.view === "history" || ui.view === "summary" ? "history" : "work";
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.view === activeTab);
  });

  if (ui.view === "plan") updatePlanTotal();

  if (ui.focusSelector) {
    const el = document.querySelector(ui.focusSelector);
    if (el) {
      el.focus();
      if (el.select && el.dataset.editInput) el.select();
    }
    ui.focusSelector = null;
  }
}

// Updates totals in place (no full re-render) so typing an estimate
// never steals a click from the button you were about to press.
function updateDerived() {
  state.items.forEach((item) => {
    const el = document.querySelector(`[data-item-est="${item.id}"]`);
    if (el) el.textContent = itemEstimateLabel(item);
  });
  const stats = $("#day-stats");
  if (stats && state.currentDay) stats.innerHTML = dayStatsHtml(state.currentDay);
  updatePlanTotal();
}

/* ---------------------------------------------------------------------
   Events (one listener per type, using data- attributes)
   --------------------------------------------------------------------- */
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const { action, id } = el.dataset;

  switch (action) {
    case "nav":
      ui.view = el.dataset.view;
      ui.editingId = null;
      render();
      break;
    case "open-plan":
      ui.planSelection = new Set();
      ui.view = "plan";
      render();
      break;
    case "cancel-plan":
      ui.view = "work";
      render();
      break;
    case "plan-all":
      ui.planSelection = new Set(getUnits().filter((u) => !u.unit.done).map((u) => u.unit.id));
      render();
      break;
    case "plan-none":
      ui.planSelection = new Set();
      render();
      break;
    case "confirm-start": confirmStartDay(); break;
    case "end-day": endDay(); break;
    case "toggle-plan": togglePlan(id); break;
    case "start-edit":
      ui.editingId = id;
      ui.focusSelector = `[data-edit-input="${id}"]`;
      render();
      break;
    case "save-edit": saveEdit(id); break;
    case "cancel-edit":
      ui.editingId = null;
      render();
      break;
    case "delete": deleteById(id); break;
    case "open-summary":
      ui.summaryId = id;
      ui.view = "summary";
      render();
      break;
  }
});

document.addEventListener("change", (e) => {
  const t = e.target;
  const kind = t.dataset ? t.dataset.change : null;
  if (!kind) return;
  const id = t.dataset.id;

  switch (kind) {
    case "toggle-unit":
      toggleUnit(id, t.checked);
      render();
      break;
    case "toggle-item":
      toggleItem(id, t.checked);
      render();
      break;
    case "plan-select":
      if (t.checked) ui.planSelection.add(id);
      else ui.planSelection.delete(id);
      updatePlanTotal();
      break;
    case "set-estimate":
      setEstimate(id, t.value);
      updateDerived();
      break;
  }
});

document.addEventListener("submit", (e) => {
  const form = e.target.closest("[data-form]");
  if (!form) return;
  e.preventDefault();
  const input = form.querySelector('input[type="text"]');
  const text = input.value.trim();
  if (!text) return;

  if (form.dataset.form === "add-item") {
    addItem(text);
    ui.focusSelector = "#new-item";
  } else if (form.dataset.form === "add-step") {
    addStep(form.dataset.id, text);
    ui.focusSelector = `[data-step-input="${form.dataset.id}"]`;
  }
  render();
});

document.addEventListener("keydown", (e) => {
  const id = e.target.dataset ? e.target.dataset.editInput : null;
  if (!id) return;
  if (e.key === "Enter") {
    e.preventDefault();
    saveEdit(id);
  } else if (e.key === "Escape") {
    ui.editingId = null;
    render();
  }
});

/* ---------------------------------------------------------------------
   Start up
   --------------------------------------------------------------------- */
$("#today-date").textContent = new Date().toLocaleDateString([], {
  weekday: "long", month: "long", day: "numeric",
});

// Keep the "so far" timer fresh while a day is running.
setInterval(() => {
  const el = $("#elapsed");
  if (el && state.currentDay) el.textContent = elapsedLabel(state.currentDay);
}, 30000);

render();