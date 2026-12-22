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

   Right now:
     1. Plan points = (planned steps you finished / planned steps) x 100.
     2. Focus bonus = up to FOCUS_BONUS_MAX extra points for following
        through on your timer goals that day. It can only ADD points, so
        using the timer can never make your score lower than skipping it.
     3. The total is capped at 100.
   Time estimates are NOT used, so they never count for or against you.

   `plan` is a list of { id, text, itemText, estimateMinutes, done, completedAt }
   `sessions` is the list of timer sessions from that day.
   ===================================================================== */
const FOCUS_BONUS_MAX = 15;

// A session counts as met if you reached the goal time, or finished the
// task early with "Stop and check off" (getting it done is the real goal).
function sessionMet(session) {
  return !!session.completed || session.elapsedMs >= session.goalMinutes * 60000;
}

// Of the time you committed to on the timer, how much did you deliver? (0 to 1)
// Returns null when you didn't use the timer.
function focusFollowThrough(sessions) {
  const committed = sessions.reduce((sum, s) => sum + s.goalMinutes * 60000, 0);
  if (!committed) return null;
  const delivered = sessions.reduce((sum, s) => {
    const goal = s.goalMinutes * 60000;
    return sum + (sessionMet(s) ? goal : Math.min(s.elapsedMs, goal));
  }, 0);
  return delivered / committed;
}

function scoreBreakdown(plan, sessions = []) {
  if (!plan.length) return null;
  const completed = plan.filter((p) => p.done).length;
  const planPoints = Math.round((completed / plan.length) * 100);
  const focus = focusFollowThrough(sessions);
  const bonus = focus === null ? 0 : focus * FOCUS_BONUS_MAX;
  const score = Math.min(100, Math.round(planPoints + bonus));
  return { score, planPoints, bonusPoints: score - planPoints, focus };
}

function calculateScore(plan, sessions = []) {
  const breakdown = scoreBreakdown(plan, sessions);
  return breakdown ? breakdown.score : null;
}

// Timer sessions that started after this day began.
function sessionsDuringDay(day) {
  return state.sessions.filter((s) => s.startedAt >= day.startedAt);
}

/* ---------------------------------------------------------------------
   State (saved) and UI state (not saved)
   --------------------------------------------------------------------- */
function defaultState() {
  return {
    items: [],        // [{ id, text, done, completedAt, estimateMinutes, steps: [...] }]
    currentDay: null, // { id, startedAt, plannedIds: [] } while a day is running
    history: [],      // finished day summaries, newest first
    timer: null,      // running stopwatch: { unitId, text, itemText, goalMinutes, startedAt, accumulatedMs, runningSince, warned }
    sessions: [],     // finished timer sessions, newest first
    settings: { sort: "deadline" }, // "deadline" or "added"
    alerts: [],       // reminder banners waiting to be dismissed
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const loaded = { ...defaultState(), ...JSON.parse(raw) };
    loaded.settings = { ...defaultState().settings, ...(loaded.settings || {}) };
    // Older saves don't have deadline fields yet.
    loaded.items.forEach((item) => {
      if (item.deadlineDate === undefined) item.deadlineDate = null;
      if (item.deadlineTime === undefined) item.deadlineTime = null;
      if (!Array.isArray(item.reminders)) item.reminders = [];
    });
    return loaded;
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
  timerPreselect: null,    // task to preselect on the Timer tab
  deadlineEditId: null,    // item whose deadline editor is open
  noteEditId: null,        // item or step whose note is being edited
  noteDraft: null,         // unsaved note text, kept across re-renders
  historyMonth: null,      // { year, month } shown on the History calendar (null = this month)
  historyDate: null,       // "YYYY-MM-DD" picked when a date has more than one finished day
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
  for (const item of sortedItems()) {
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
    dueText: dueText(item),
    comment: unit.comment || "",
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
function addItem(text, deadlineDate = "", deadlineTime = "") {
  const item = {
    id: uid("item"),
    text,
    done: false,
    completedAt: null,
    estimateMinutes: null,
    steps: [],
    deadlineDate: deadlineDate || null,
    deadlineTime: deadlineDate && deadlineTime ? deadlineTime : null,
    reminders: [],
  };
  if (item.deadlineDate) item.reminders.push(newReminder(item, defaultReminderMinutes(item)));
  state.items.push(item);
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

function saveNote(id) {
  const input = document.querySelector(`[data-note-input="${id}"]`);
  const found = findAnything(id);
  if (found && input) {
    found.target.comment = input.value.trim();
    saveState();
  }
  ui.noteEditId = null;
  ui.noteDraft = null;
  render();
}

function deleteNote(id) {
  const found = findAnything(id);
  if (found) {
    found.target.comment = "";
    saveState();
  }
  ui.noteEditId = null;
  ui.noteDraft = null;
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
  const daySessions = sessionsDuringDay(day);
  return {
    total: planned.length,
    done: done.length,
    plannedMinutes: planned.reduce((s, p) => s + (p.unit.estimateMinutes || 0), 0),
    completedMinutes: done.reduce((s, p) => s + (p.unit.estimateMinutes || 0), 0),
    missingEstimates: planned.filter((p) => !p.unit.estimateMinutes).length,
    score: calculateScore(planned.map(snapUnit), daySessions),
    timedTotal: daySessions.length,
    timedMet: daySessions.filter(sessionMet).length,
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

  const progress = sortedItems().map((item) => {
    const total = item.steps.length || 1;
    const done = item.steps.length ? item.steps.filter((s) => s.done).length : item.done ? 1 : 0;
    return { text: item.text, done, total };
  });

  const sumMinutes = (list) => list.reduce((s, p) => s + p.estimateMinutes, 0);

  const sessions = sessionsDuringDay(day);
  const breakdown = scoreBreakdown(plan, sessions);

  return {
    id: day.id,
    startedAt: day.startedAt,
    endedAt,
    score: breakdown ? breakdown.score : null,
    scoreParts: breakdown ? { plan: breakdown.planPoints, bonus: breakdown.bonusPoints } : null,
    timed: sessions.slice().reverse().map((x) => ({
      text: x.text,
      itemText: x.itemText,
      goalMinutes: x.goalMinutes,
      elapsedMs: x.elapsedMs,
      completed: !!x.completed,
      met: sessionMet(x),
    })),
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
  const timerRunning = !!state.timer;
  const message = timerRunning
    ? "Your timer is still running. Ending the day will stop it and save the session. Continue?"
    : "End your day and see your summary?";
  if (!confirm(message)) return;
  if (timerRunning) logTimerSession(false);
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
    ${s.timedTotal ? `<div class="stat"><span class="stat-num">${s.timedMet} of ${s.timedTotal}</span><span class="stat-label">timer goals met</span></div>` : ""}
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

/* Notes: one free-text note per work item and per step */
function noteButton(target) {
  if (ui.noteEditId === target.id) return "";
  return `<button class="link-btn" data-action="note-edit" data-id="${target.id}">${target.comment ? "Edit note" : "Add note"}</button>`;
}

function noteHtml(target, cls) {
  if (ui.noteEditId === target.id) {
    const text = ui.noteDraft !== null ? ui.noteDraft : target.comment || "";
    return `
      <div class="${cls}">
        <div class="note-editor">
          <textarea data-note-input="${target.id}" rows="3" maxlength="2000" placeholder="Write a note" aria-label="Note">${esc(text)}</textarea>
          <div class="note-actions">
            <button class="btn small primary" data-action="save-note" data-id="${target.id}">Save note</button>
            <button class="btn small" data-action="cancel-note">Cancel</button>
            ${target.comment ? `<button class="link-btn danger" data-action="delete-note" data-id="${target.id}">Delete note</button>` : ""}
          </div>
        </div>
      </div>`;
  }
  if (!target.comment) return "";
  return `<div class="${cls}"><div class="note">${esc(target.comment)}</div></div>`;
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
        ${timerButton(step.id, step.done)}
        ${planButton(step.id, step.done)}
        ${noteButton(step)}
        ${rowActions(step.id)}
      </div>
      ${noteHtml(step, "step-note")}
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
            <span class="due-wrap" data-due-wrap="${item.id}">${dueMetaHtml(item)}</span>
            ${hasSteps ? `<span data-item-est="${item.id}">${itemEstimateLabel(item)}</span>` : ""}
            ${stamp ? `<span class="stamp">Finished ${fmtStamp(stamp)}</span>` : ""}
          </div>
        </div>
        <div class="head-actions">
          ${hasSteps ? "" : estInput(item)}
          ${hasSteps ? "" : timerButton(item.id, done)}
          ${hasSteps ? "" : planButton(item.id, done)}
          ${deadlineButton(item)}
          ${noteButton(item)}
          ${rowActions(item.id)}
        </div>
      </div>
      ${noteHtml(item, "item-note")}
      <div class="progress" aria-hidden="true"><div class="progress-bar" style="width:${pct}%"></div></div>
      ${ui.deadlineEditId === item.id ? renderDeadlineEditor(item) : ""}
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
      <div class="add-item-row">
        <label class="mini">Deadline date (optional)<input type="date" id="new-date"></label>
        <label class="mini">Time (optional)<input type="time" id="new-time"></label>
        <button class="btn primary" type="submit">Add work</button>
      </div>
    </form>
    ${state.items.length > 1 ? sortControlHtml() : ""}
    ${state.items.length
      ? sortedItems().map(renderItem).join("")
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
        ${u.item.steps.length ? "" : dueChipHtml(u.item)}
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

  const groups = sortedItems()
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
        ${g.item.steps.length ? `<div class="plan-head"><h3>${esc(g.item.text)}</h3>${dueChipHtml(g.item)}</div>` : ""}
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
        ${rec.scoreParts ? `<p class="muted score-parts">${rec.scoreParts.plan} from your plan${rec.scoreParts.bonus ? `, plus ${rec.scoreParts.bonus} for hitting timer goals` : ""}</p>` : ""}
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
          <span class="what">${esc(t.text)}${t.itemText !== t.text ? `<span class="sub">${esc(t.itemText)}</span>` : ""}${t.comment ? `<span class="sub note-sub">${esc(t.comment)}</span>` : ""}</span>
          ${t.planned ? "" : `<span class="tag">Not in plan</span>`}
        </li>`).join("")}</ul>` : `<p class="empty-line">Nothing was checked off.</p>`}
    </section>

    ${rec.timed && rec.timed.length ? `
    <section class="section">
      <h2>Timer goals: ${rec.timed.filter((t) => t.met).length} of ${rec.timed.length} met</h2>
      <ul class="rows">${rec.timed.map((t) => `
        <li>
          <span class="what">${esc(t.text)}${t.itemText !== t.text ? `<span class="sub">${esc(t.itemText)}</span>` : ""}</span>
          <span class="tag">${t.elapsedMs >= t.goalMinutes * 60000 ? "Goal met" : t.completed ? "Finished early" : "Short of goal"}</span>
          <span class="right">${fmtClock(t.elapsedMs)} of ${fmtClock(t.goalMinutes * 60000)}</span>
        </li>`).join("")}</ul>
    </section>` : ""}

    ${planMissed.length ? `
    <section class="section">
      <h2>Planned but not finished</h2>
      <ul class="rows">${planMissed.map((p) => `
        <li>
          <span class="what">${esc(p.text)}${p.itemText !== p.text ? `<span class="sub">${esc(p.itemText)}</span>` : ""}${p.comment ? `<span class="sub note-sub">${esc(p.comment)}</span>` : ""}</span>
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
          <h3>${esc(itemText)}</h3>${list[0].dueText ? `<p class="muted due-note">${esc(list[0].dueText)}</p>` : ""}
          <ul class="rows">${list.map((r) => `
            <li>
              <span class="what">${esc(r.text)}${r.comment ? `<span class="sub note-sub">${esc(r.comment)}</span>` : ""}</span>
              <span class="right">${r.estimateMinutes ? fmtMinutes(r.estimateMinutes) : ""}</span>
            </li>`).join("")}</ul>
        </div>`).join("") : `<p class="empty-line">Everything is done. Nothing left.</p>`}
    </section>`;
}

/* ---------------------------------------------------------------------
   History calendar
   --------------------------------------------------------------------- */
const WEEK_STARTS_ON = 0; // 0 = Sunday first, 1 = Monday first

// Local calendar date of a timestamp, like "2026-12-22"
function dateKey(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function historyForDate(key) {
  return state.history.filter((rec) => dateKey(rec.startedAt) === key);
}

function shiftCalendar(delta) {
  const now = new Date();
  const base = ui.historyMonth || { year: now.getFullYear(), month: now.getMonth() };
  const index = base.year * 12 + base.month + delta;
  ui.historyMonth = { year: Math.floor(index / 12), month: index % 12 };
  ui.historyDate = null;
  render();
}

function historyRowHtml(rec) {
  const done = rec.plan.filter((p) => p.done).length;
  return `
    <li>
      <button class="history-btn" data-action="open-summary" data-id="${rec.id}">
        ${ringHtml(rec.score)}
        <div class="info">
          <strong>${fmtDate(rec.startedAt)}</strong>
          <span>${done} of ${rec.plan.length} planned steps, ${fmtTime(rec.startedAt)} to ${fmtTime(rec.endedAt)}</span>
        </div>
      </button>
    </li>`;
}

function renderHistory() {
  if (!state.history.length) {
    return `<div class="empty"><h2>No finished days yet</h2><p>Your summaries and scores show up here after you press End Day.</p></div>`;
  }

  const now = new Date();
  const m = ui.historyMonth || { year: now.getFullYear(), month: now.getMonth() };
  const monthIndex = m.year * 12 + m.month;
  const currentIndex = now.getFullYear() * 12 + now.getMonth();
  const first = new Date(state.history.reduce((min, r) => (r.startedAt < min ? r.startedAt : min), state.history[0].startedAt));
  const earliestIndex = first.getFullYear() * 12 + first.getMonth();
  const canPrev = monthIndex > Math.min(earliestIndex, currentIndex);
  const canNext = monthIndex < currentIndex;

  // Group finished days by calendar date (newest first within a date)
  const byDate = {};
  state.history.forEach((rec) => {
    const key = dateKey(rec.startedAt);
    (byDate[key] = byDate[key] || []).push(rec);
  });

  const prefix = `${m.year}-${pad2(m.month + 1)}-`;
  const monthKeys = Object.keys(byDate).filter((k) => k.startsWith(prefix));
  const scored = monthKeys.flatMap((k) => byDate[k]).filter((r) => typeof r.score === "number");
  const average = scored.length ? Math.round(scored.reduce((sum, r) => sum + r.score, 0) / scored.length) : null;
  const statsText = monthKeys.length
    ? `${monthKeys.length} ${monthKeys.length === 1 ? "day" : "days"} tracked${average !== null ? `, average score ${average}` : ""}`
    : "No finished days this month.";

  const title = new Date(m.year, m.month, 1).toLocaleDateString([], { month: "long", year: "numeric" });
  const daysInMonth = new Date(m.year, m.month + 1, 0).getDate();
  const lead = (new Date(m.year, m.month, 1).getDay() - WEEK_STARTS_ON + 7) % 7;
  const todayKey = dateKey(now.toISOString());

  // 2023-01-01 was a Sunday, so it gives us the weekday names in order.
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Date(2023, 0, 1 + ((i + WEEK_STARTS_ON) % 7)).toLocaleDateString([], { weekday: "short" }));

  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(`<div class="cal-cell blank"></div>`);
  for (let day = 1; day <= daysInMonth; day++) {
    const key = `${prefix}${pad2(day)}`;
    const recs = byDate[key];
    const classes = `cal-cell${key === todayKey ? " today" : ""}${ui.historyDate === key ? " selected" : ""}`;
    if (!recs) {
      cells.push(`<div class="${classes}"><span class="cal-num">${day}</span></div>`);
      continue;
    }
    const rec = recs[0];
    const label = `${new Date(m.year, m.month, day).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })}: ${typeof rec.score === "number" ? `score ${rec.score}` : "no score"}${recs.length > 1 ? `, ${recs.length} finished days` : ""}`;
    cells.push(`
      <button class="${classes} has-data" data-action="cal-day" data-date="${key}" aria-label="${esc(label)}">
        <span class="cal-num">${day}</span>
        ${ringHtml(rec.score)}
        ${recs.length > 1 ? `<span class="cal-more">+${recs.length - 1}</span>` : ""}
      </button>`);
  }

  const picked = ui.historyDate && ui.historyDate.startsWith(prefix) ? historyForDate(ui.historyDate) : [];

  return `
    <div class="cal-head">
      <h2 class="cal-title">${title}</h2>
      <div class="cal-nav">
        <button class="btn small" data-action="cal-prev" ${canPrev ? "" : "disabled"} aria-label="Previous month">Previous</button>
        <button class="btn small" data-action="cal-today">Today</button>
        <button class="btn small" data-action="cal-next" ${canNext ? "" : "disabled"} aria-label="Next month">Next</button>
      </div>
    </div>
    <p class="cal-stats">${statsText}</p>
    <div class="cal-grid">
      ${weekdays.map((w) => `<div class="cal-dow">${w}</div>`).join("")}
      ${cells.join("")}
    </div>
    ${picked.length > 1 ? `
    <section class="section cal-picked">
      <h2>${fmtDate(picked[0].startedAt)}: ${picked.length} finished days</h2>
      <ul class="history-list">${picked.map(historyRowHtml).join("")}</ul>
    </section>` : ""}`;
}

/* ---------------------------------------------------------------------
   Deadlines, reminders, and sorting

   - A deadline is a date, with an optional time.
   - Without a time it counts as "all day": it is due at the end of that
     day, and reminders are measured from 9:00 AM that day.
   - Each reminder is "N minutes before" the deadline. Like Google
     Calendar, you can add several per item.
   - Reminders only fire while this page is open (a tab in the
     background is fine). Use "Add to Google Calendar" for alerts
     that work when the app is closed.
   --------------------------------------------------------------------- */
function dueMoment(item) {
  if (!item.deadlineDate) return null;
  const [y, m, d] = item.deadlineDate.split("-").map(Number);
  if (item.deadlineTime) {
    const [hh, mm] = item.deadlineTime.split(":").map(Number);
    return new Date(y, m - 1, d, hh, mm);
  }
  return new Date(y, m - 1, d, 23, 59);
}

function reminderBase(item) {
  const [y, m, d] = item.deadlineDate.split("-").map(Number);
  if (item.deadlineTime) {
    const [hh, mm] = item.deadlineTime.split(":").map(Number);
    return new Date(y, m - 1, d, hh, mm);
  }
  return new Date(y, m - 1, d, 9, 0);
}

function reminderMoment(item, reminder) {
  return new Date(reminderBase(item).getTime() - reminder.minutesBefore * 60000);
}

function defaultReminderMinutes(item) {
  return item.deadlineTime ? 60 : 1440;
}

// A reminder whose time has already passed is marked sent, so it never fires late.
function newReminder(item, minutesBefore) {
  const reminder = { id: uid("rem"), minutesBefore, fired: false };
  reminder.fired = reminderMoment(item, reminder).getTime() <= Date.now();
  return reminder;
}

function rearmReminders(item) {
  (item.reminders || []).forEach((r) => {
    r.fired = reminderMoment(item, r).getTime() <= Date.now();
  });
}

function dayDiff(date) {
  const a = new Date();
  a.setHours(0, 0, 0, 0);
  const b = new Date(date);
  b.setHours(0, 0, 0, 0);
  return Math.round((b - a) / 86400000);
}

function dueText(item) {
  const due = dueMoment(item);
  if (!due) return "";
  return `Due ${fmtDate(due)}${item.deadlineTime ? ", " + fmtTime(due) : ""}`;
}

function deadlineStatus(item) {
  const due = dueMoment(item);
  if (!due || itemDone(item)) return null;
  const diff = dayDiff(due);
  if (due.getTime() < Date.now()) {
    if (diff === 0) return { text: "Overdue", level: "over" };
    const n = -diff;
    return { text: `Overdue by ${n} day${n === 1 ? "" : "s"}`, level: "over" };
  }
  if (diff === 0) return { text: "Today", level: "soon" };
  if (diff === 1) return { text: "Tomorrow", level: "soon" };
  return { text: `In ${diff} days`, level: diff <= 3 ? "soon" : "later" };
}

function dueMetaHtml(item) {
  if (!item.deadlineDate) return "";
  const status = deadlineStatus(item);
  return `<span class="due-date">${esc(dueText(item))}</span>${status ? `<span class="due-chip ${status.level}">${status.text}</span>` : ""}`;
}

function dueChipHtml(item) {
  return item.deadlineDate ? `<span class="due-wrap">${dueMetaHtml(item)}</span>` : "";
}

/* ----- Sorting (view only: your saved order never changes) ----- */
function sortedItems() {
  if (state.settings.sort !== "deadline") return state.items;
  return state.items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aDone = itemDone(a.item);
      const bDone = itemDone(b.item);
      if (aDone !== bDone) return aDone ? 1 : -1;            // finished work sinks to the bottom
      const aDue = dueMoment(a.item);
      const bDue = dueMoment(b.item);
      if (aDue && bDue && aDue.getTime() !== bDue.getTime()) return aDue - bDue;
      if (aDue && !bDue) return -1;                          // no deadline goes after deadlines
      if (!aDue && bDue) return 1;
      return a.index - b.index;
    })
    .map((x) => x.item);
}

function sortControlHtml() {
  const mode = state.settings.sort;
  return `
    <div class="list-tools">
      <label>Sort by
        <select id="sort-mode" data-change="sort-mode">
          <option value="deadline" ${mode === "deadline" ? "selected" : ""}>Deadline, soonest first</option>
          <option value="added" ${mode === "added" ? "selected" : ""}>Order added</option>
        </select>
      </label>
    </div>`;
}

/* ----- Reminder wording ----- */
function reminderLabel(minutes, item) {
  const hasTime = !!item.deadlineTime;
  let text;
  if (minutes === 0) {
    text = hasTime ? "At time of deadline" : "On the day";
  } else {
    const [size, name] = minutes % 10080 === 0 ? [10080, "week"]
      : minutes % 1440 === 0 ? [1440, "day"]
      : minutes % 60 === 0 ? [60, "hour"]
      : [1, "minute"];
    const n = minutes / size;
    text = `${n} ${name}${n === 1 ? "" : "s"} before`;
  }
  return hasTime ? text : `${text} at 9:00 AM`;
}

function reminderTimeText(item, reminder) {
  const when = reminderMoment(item, reminder);
  return `${fmtDate(when)}, ${fmtTime(when)}${reminder.fired ? ", passed" : ""}`;
}

function presetOptionsHtml(item) {
  const presets = item.deadlineTime ? [0, 10, 30, 60, 120, 1440, 2880, 10080] : [0, 1440, 2880, 10080];
  return presets.map((m) => `<option value="${m}">${esc(reminderLabel(m, item))}</option>`).join("")
    + `<option value="custom">Custom…</option>`;
}

/* ----- Deadline editor (opens inside the item card) ----- */
function deadlineButton(item) {
  if (ui.deadlineEditId === item.id) return "";
  return `<button class="link-btn" data-action="deadline-edit" data-id="${item.id}">${item.deadlineDate ? "Deadline" : "Set deadline"}</button>`;
}

function googleCalendarUrl(item) {
  const [y, m, d] = item.deadlineDate.split("-").map(Number);
  const day = (dt) => `${dt.getFullYear()}${pad2(dt.getMonth() + 1)}${pad2(dt.getDate())}`;
  let dates;
  if (item.deadlineTime) {
    const [hh, mm] = item.deadlineTime.split(":").map(Number);
    const start = new Date(y, m - 1, d, hh, mm);
    const end = new Date(start.getTime() + 30 * 60000);
    const stamp = (dt) => `${day(dt)}T${pad2(dt.getHours())}${pad2(dt.getMinutes())}00`;
    dates = `${stamp(start)}/${stamp(end)}`;
  } else {
    dates = `${day(new Date(y, m - 1, d))}/${day(new Date(y, m - 1, d + 1))}`;
  }
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: `Due: ${item.text}`,
    dates,
    details: "Deadline from Work Tracker",
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function renderDeadlineEditor(item) {
  const id = item.id;
  const reminders = item.reminders || [];
  const hasDate = !!item.deadlineDate;
  return `
    <div class="deadline-editor">
      <div class="dl-row">
        <label class="mini">Deadline date<input type="date" value="${item.deadlineDate || ""}" data-change="deadline-date" data-id="${id}"></label>
        <label class="mini">Time (optional)<input type="time" value="${item.deadlineTime || ""}" data-change="deadline-time" data-id="${id}" ${hasDate ? "" : "disabled"}></label>
      </div>
      ${hasDate ? `
      <div class="reminders">
        <p class="dl-title">Reminders</p>
        ${reminders.length ? `<ul class="rem-list">${reminders.map((r) => `
          <li>
            <span>${esc(reminderLabel(r.minutesBefore, item))}</span>
            <span class="muted" data-rem-time="${r.id}">${esc(reminderTimeText(item, r))}</span>
            <button class="link-btn danger" data-action="remove-reminder" data-id="${id}" data-rem="${r.id}">Remove</button>
          </li>`).join("")}</ul>` : `<p class="muted">No reminders yet.</p>`}
        <div class="rem-add">
          <select id="rem-select-${id}" data-change="rem-select" data-id="${id}" aria-label="Reminder time">${presetOptionsHtml(item)}</select>
          <span class="rem-custom hidden" id="rem-custom-${id}">
            <input type="number" id="rem-n-${id}" min="1" step="1" value="15" aria-label="Custom reminder amount">
            <select id="rem-unit-${id}" aria-label="Custom reminder unit">
              <option value="1">minutes</option>
              <option value="60">hours</option>
              <option value="1440">days</option>
            </select>
            <span class="muted">before</span>
          </span>
          <button class="btn small" data-action="add-reminder" data-id="${id}">Add reminder</button>
        </div>
      </div>` : `<p class="muted">Pick a date to add reminders.</p>`}
      <div class="dl-actions">
        <button class="btn small primary" data-action="deadline-close">Done</button>
        ${hasDate ? `<a class="btn small" href="${esc(googleCalendarUrl(item))}" target="_blank" rel="noopener">Add to Google Calendar</a>
        <button class="btn small" data-action="deadline-clear" data-id="${id}">Clear deadline</button>` : ""}
      </div>
    </div>`;
}

/* ----- Deadline actions ----- */
function clearDeadline(id) {
  const item = findItem(id);
  if (!item) return;
  item.deadlineDate = null;
  item.deadlineTime = null;
  item.reminders = [];
  saveState();
  render();
}

function addReminderFromUi(itemId) {
  const item = findItem(itemId);
  const select = $(`#rem-select-${itemId}`);
  if (!item || !item.deadlineDate || !select) return;

  let minutes;
  if (select.value === "custom") {
    const n = parseInt($(`#rem-n-${itemId}`).value, 10);
    const unit = parseInt($(`#rem-unit-${itemId}`).value, 10);
    if (!(n > 0)) return;
    minutes = n * unit;
  } else {
    minutes = parseInt(select.value, 10);
  }
  if (!Number.isFinite(minutes) || minutes < 0) return;

  item.reminders = item.reminders || [];
  if (!item.reminders.some((r) => r.minutesBefore === minutes)) {
    item.reminders.push(newReminder(item, minutes));
    item.reminders.sort((a, b) => b.minutesBefore - a.minutesBefore); // earliest first
  }
  requestNotifyPermission();
  saveState();
  render();
}

function removeReminder(itemId, reminderId) {
  const item = findItem(itemId);
  if (!item) return;
  item.reminders = (item.reminders || []).filter((r) => r.id !== reminderId);
  saveState();
  render();
}

// Updates text in place (no full re-render) while a date or time is being typed.
function updateDeadlineDerived(itemId) {
  const item = findItem(itemId);
  if (!item) return;
  const wrap = document.querySelector(`[data-due-wrap="${itemId}"]`);
  if (wrap) wrap.innerHTML = dueMetaHtml(item);
  (item.reminders || []).forEach((r) => {
    const el = document.querySelector(`[data-rem-time="${r.id}"]`);
    if (el) el.textContent = reminderTimeText(item, r);
  });
  const select = $(`#rem-select-${itemId}`);
  if (select) {
    const current = select.value;
    select.innerHTML = presetOptionsHtml(item);
    if ([...select.options].some((o) => o.value === current)) select.value = current;
  }
}

function refreshDueLabels() {
  state.items.forEach((item) => {
    const wrap = document.querySelector(`[data-due-wrap="${item.id}"]`);
    if (wrap) wrap.innerHTML = dueMetaHtml(item);
  });
}

/* ----- Firing reminders ----- */
function requestNotifyPermission() {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      Notification.requestPermission();
    }
  } catch (err) { /* not supported */ }
}

function checkReminders() {
  const now = Date.now();
  const due = [];
  state.items.forEach((item) => {
    if (!item.deadlineDate || itemDone(item)) return;
    (item.reminders || []).forEach((r) => {
      if (!r.fired && reminderMoment(item, r).getTime() <= now) {
        r.fired = true;
        due.push({ item, reminder: r });
      }
    });
  });
  if (!due.length) return;

  saveState();
  due.forEach(({ item, reminder }) => {
    const title = `Reminder: ${item.text}`;
    const body = `${dueText(item)} (${reminderLabel(reminder.minutesBefore, item).toLowerCase()})`;
    state.alerts.unshift({ id: uid("alert"), title, body });
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        new Notification(title, { body });
      }
    } catch (err) {
      console.error("Could not show notification:", err);
    }
  });
  state.alerts = state.alerts.slice(0, 20);
  saveState();
  playBeeps();
  renderAlerts();
}

function renderAlerts() {
  const el = $("#alerts");
  if (!el) return;
  el.innerHTML = state.alerts.map((a) => `
    <div class="alert-banner" role="alert">
      <div><strong>${esc(a.title)}</strong><span>${esc(a.body)}</span></div>
      <button class="link-btn" data-action="dismiss-alert" data-id="${a.id}">Dismiss</button>
    </div>`).join("");
}

/* ---------------------------------------------------------------------
   Timer: pick a task, set a goal, a stopwatch counts up.
   At the goal time it warns you, but it keeps running.
   Elapsed time is calculated from timestamps, so it stays correct
   if the tab is in the background or the page is refreshed.
   --------------------------------------------------------------------- */
const BASE_TITLE = "Work Tracker";

function pad2(n) {
  return String(n).padStart(2, "0");
}

// 754000 ms -> "12:34", 3754000 ms -> "1:02:34"
function fmtClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return h ? `${h}:${pad2(m)}:${pad2(sec)}` : `${pad2(m)}:${pad2(sec)}`;
}

function timerElapsedMs(t) {
  return t.accumulatedMs + (t.runningSince ? Date.now() - new Date(t.runningSince).getTime() : 0);
}

/* ----- Sound (browsers only allow audio after a click, so we prepare it on clicks) ----- */
let audioCtx = null;

function ensureAudio() {
  try {
    if (!audioCtx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
  } catch (err) {
    console.error("Audio not available:", err);
  }
}

function playBeeps() {
  ensureAudio();
  if (!audioCtx) return;
  try {
    const start = audioCtx.currentTime;
    [0, 0.35, 0.7].forEach((offset) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.25, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.25);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(start + offset);
      osc.stop(start + offset + 0.3);
    });
  } catch (err) {
    console.error("Could not play sound:", err);
  }
}

/* ----- The warning: sound, vibration, system notification (the banner is in updateTimerDisplay) ----- */
function fireGoalWarning(t) {
  playBeeps();
  try {
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  } catch (err) { /* not supported */ }
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      new Notification("Goal time is up", {
        body: `${t.text}: you reached ${t.goalMinutes} min. The timer is still running.`,
      });
    }
  } catch (err) {
    console.error("Could not show notification:", err);
  }
}

/* ----- Timer actions ----- */
function startTimer() {
  const select = $("#timer-task");
  const goalInput = $("#timer-goal");
  const error = $("#timer-error");
  const found = select ? findUnit(select.value) : null;
  const goal = parseInt(goalInput ? goalInput.value : "", 10);

  if (!found) {
    if (error) error.textContent = "Pick a task to time.";
    return;
  }
  if (!Number.isFinite(goal) || goal < 1) {
    if (error) error.textContent = "Enter a goal time of at least 1 minute.";
    return;
  }

  state.timer = {
    unitId: found.unit.id,
    text: found.unit.text,
    itemText: found.item.text,
    goalMinutes: Math.min(goal, 1440),
    startedAt: nowISO(),
    accumulatedMs: 0,
    runningSince: nowISO(),
    warned: false,
  };

  ensureAudio();
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") {
      Notification.requestPermission();
    }
  } catch (err) { /* not supported */ }

  saveState();
  render();
}

function togglePause() {
  const t = state.timer;
  if (!t) return;
  if (t.runningSince) {
    t.accumulatedMs = timerElapsedMs(t);
    t.runningSince = null;
  } else {
    t.runningSince = nowISO();
  }
  saveState();
  render();
}

function logTimerSession(markDone) {
  const t = state.timer;
  if (!t) return;
  state.sessions.unshift({
    id: uid("sess"),
    unitId: t.unitId,
    text: t.text,
    itemText: t.itemText,
    goalMinutes: t.goalMinutes,
    elapsedMs: timerElapsedMs(t),
    startedAt: t.startedAt,
    endedAt: nowISO(),
    completed: !!markDone,
  });
  state.sessions = state.sessions.slice(0, 200);
  state.timer = null;
  if (markDone) {
    const found = findUnit(t.unitId);
    if (found) setUnitDone(found.unit, true);
  }
}

function finishTimer(markDone) {
  if (!state.timer) return;
  logTimerSession(markDone);
  saveState();
  render();
}

// Runs every second. Only touches a few text nodes, never the whole page.
function timerTick() {
  const t = state.timer;
  if (!t) return;
  if (!t.warned && timerElapsedMs(t) >= t.goalMinutes * 60000) {
    t.warned = true;
    saveState();
    fireGoalWarning(t);
  }
  updateTimerDisplay();
}

function setText(selector, text) {
  const el = $(selector);
  if (el) el.textContent = text;
}

function updateTimerDisplay() {
  const t = state.timer;
  if (!t) {
    if (document.title !== BASE_TITLE) document.title = BASE_TITLE;
    return;
  }
  const elapsed = timerElapsedMs(t);
  const goalMs = t.goalMinutes * 60000;
  const over = elapsed >= goalMs;
  const clock = fmtClock(elapsed);

  setText("#timer-clock", clock);
  setText("#strip-clock", clock);
  setText("#timer-goal-text", over ? `Goal was ${fmtClock(goalMs)}` : `Goal ${fmtClock(goalMs)}, ${fmtClock(goalMs - elapsed)} left`);
  setText("#timer-alert", over ? `Goal time is up. You are ${fmtClock(elapsed - goalMs)} over, and the timer is still running.` : "");

  const bar = $("#timer-bar");
  if (bar) bar.style.width = `${Math.min(100, (elapsed / goalMs) * 100)}%`;

  document.querySelectorAll("[data-timer-ui]").forEach((el) => el.classList.toggle("over", over));

  const title = over ? `Time's up: ${t.text}` : BASE_TITLE;
  if (document.title !== title) document.title = title;
}

/* ----- Timer rendering ----- */
function timerButton(id, done) {
  if (done || state.timer) return "";
  return `<button class="link-btn" data-action="timer-for" data-id="${id}" title="Start a timer for this">Time it</button>`;
}

function renderTimerStrip() {
  const el = $("#timer-strip");
  if (!el) return;
  const t = state.timer;
  if (!t || ui.view === "timer") {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `
    <button class="timer-strip" data-action="nav" data-view="timer" data-timer-ui>
      <span class="strip-task">${esc(t.text)}</span>
      <span class="strip-clock" id="strip-clock">00:00</span>
    </button>`;
}

function renderTimerSetup() {
  const units = getUnits().filter((u) => !u.unit.done);
  if (!units.length) {
    return `
      <div class="empty">
        <h2>No task to time</h2>
        <p>Add some work or steps first, then come back to start a timer.</p>
        <button class="btn" data-action="nav" data-view="work">Go to work</button>
      </div>`;
  }
  const selectedId = units.some((u) => u.unit.id === ui.timerPreselect) ? ui.timerPreselect : units[0].unit.id;
  const selected = units.find((u) => u.unit.id === selectedId);
  const defaultGoal = selected.unit.estimateMinutes || 25;

  return `
    <section class="timer-setup">
      <h2>Focus timer</h2>
      <p class="muted">Pick a task and a goal time. The stopwatch counts up and warns you at the goal, but keeps running until you stop it.</p>
      <div class="field">
        <label for="timer-task">Task</label>
        <select id="timer-task" data-change="timer-task">
          ${units.map((u) => `<option value="${u.unit.id}" ${u.unit.id === selectedId ? "selected" : ""}>${esc(u.item.steps.length ? `${u.item.text}: ${u.unit.text}` : u.unit.text)}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label for="timer-goal">Goal time (minutes)</label>
        <div class="goal-row">
          <input type="number" id="timer-goal" min="1" max="1440" step="1" inputmode="numeric" value="${defaultGoal}">
          ${[15, 25, 45, 60].map((m) => `<button type="button" class="chip" data-action="goal-chip" data-min="${m}">${m}</button>`).join("")}
        </div>
      </div>
      <p class="form-error" id="timer-error" role="alert"></p>
      <button class="btn primary" data-action="timer-start">Start timer</button>
    </section>`;
}

function timerNoteHtml(t) {
  const found = findUnit(t.unitId);
  return found && found.unit.comment ? `<div class="note timer-note">${esc(found.unit.comment)}</div>` : "";
}

function renderTimerRunning(t) {
  const paused = !t.runningSince;
  return `
    <section class="timer-card" data-timer-ui>
      <h2>${esc(t.text)}</h2>
      ${t.itemText !== t.text ? `<p class="muted">${esc(t.itemText)}</p>` : ""}
      ${timerNoteHtml(t)}
      <div class="timer-clock" id="timer-clock">00:00</div>
      <div class="progress" aria-hidden="true"><div class="progress-bar" id="timer-bar"></div></div>
      <p class="muted" id="timer-goal-text"></p>
      <p class="timer-alert" id="timer-alert" role="alert"></p>
      ${paused ? `<p class="muted">Paused</p>` : ""}
      <div class="timer-actions">
        <button class="btn" data-action="timer-pause">${paused ? "Resume" : "Pause"}</button>
        <button class="btn dark" data-action="timer-stop">Stop</button>
        <button class="btn primary" data-action="timer-stop-done">Stop and check off</button>
      </div>
    </section>`;
}

function renderSessions() {
  const today = new Date().toDateString();
  const list = state.sessions.filter((s) => new Date(s.startedAt).toDateString() === today);
  if (!list.length) return "";
  const totalMs = list.reduce((sum, s) => sum + s.elapsedMs, 0);
  return `
    <section class="section">
      <h2>Timed today: ${fmtMinutes(Math.round(totalMs / 60000))}</h2>
      <ul class="rows">${list.map((s) => `
        <li>
          <span class="time">${fmtTime(s.startedAt)}</span>
          <span class="what">${esc(s.text)}${s.itemText !== s.text ? `<span class="sub">${esc(s.itemText)}</span>` : ""}</span>
          ${s.elapsedMs > s.goalMinutes * 60000 ? `<span class="tag">Over goal</span>` : ""}
          <span class="right">${fmtClock(s.elapsedMs)} of ${fmtClock(s.goalMinutes * 60000)}</span>
        </li>`).join("")}</ul>
    </section>`;
}

function renderTimer() {
  return (state.timer ? renderTimerRunning(state.timer) : renderTimerSetup()) + renderSessions();
}

/* ---------------------------------------------------------------------
   Main render
   --------------------------------------------------------------------- */
function render() {
  // Keep what you've typed in an open note if something else triggers a re-render.
  const openNote = ui.noteEditId ? document.querySelector(`[data-note-input="${ui.noteEditId}"]`) : null;
  if (openNote) ui.noteDraft = openNote.value;

  let html = "";
  switch (ui.view) {
    case "plan": html = renderPlan(); break;
    case "timer": html = renderTimer(); break;
    case "summary": html = renderSummary(state.history.find((h) => h.id === ui.summaryId)); break;
    case "history": html = renderHistory(); break;
    default: html = renderWork();
  }
  $("#app").innerHTML = html;

  const activeTab = ui.view === "history" || ui.view === "summary" ? "history" : ui.view === "timer" ? "timer" : "work";
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.view === activeTab);
  });

  if (ui.view === "plan") updatePlanTotal();
  renderTimerStrip();
  renderAlerts();
  updateTimerDisplay();

  if (ui.focusSelector) {
    const el = document.querySelector(ui.focusSelector);
    if (el) {
      el.focus();
      if (el.select && el.dataset.editInput) el.select();
      if (el.setSelectionRange && el.dataset.noteInput) el.setSelectionRange(el.value.length, el.value.length);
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
  ensureAudio(); // any click lets the browser play the timer sound later
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const { action, id } = el.dataset;

  switch (action) {
    case "nav":
      ui.view = el.dataset.view;
      ui.editingId = null;
      ui.timerPreselect = null;
      render();
      break;
    case "timer-for":
      ui.timerPreselect = id;
      ui.view = "timer";
      render();
      break;
    case "timer-start": startTimer(); break;
    case "deadline-edit":
      ui.deadlineEditId = id;
      requestNotifyPermission();
      render();
      break;
    case "deadline-close":
      ui.deadlineEditId = null;
      render();
      break;
    case "deadline-clear": clearDeadline(id); break;
    case "add-reminder": addReminderFromUi(id); break;
    case "remove-reminder": removeReminder(id, el.dataset.rem); break;
    case "dismiss-alert":
      state.alerts = state.alerts.filter((a) => a.id !== id);
      saveState();
      renderAlerts();
      break;
    case "timer-pause": togglePause(); break;
    case "timer-stop": finishTimer(false); break;
    case "timer-stop-done": finishTimer(true); break;
    case "goal-chip": {
      const goal = $("#timer-goal");
      if (goal) goal.value = el.dataset.min;
      break;
    }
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
    case "note-edit":
      ui.noteEditId = id;
      ui.noteDraft = null;
      ui.focusSelector = `[data-note-input="${id}"]`;
      render();
      break;
    case "save-note": saveNote(id); break;
    case "cancel-note":
      ui.noteEditId = null;
      ui.noteDraft = null;
      render();
      break;
    case "delete-note": deleteNote(id); break;
    case "cancel-edit":
      ui.editingId = null;
      render();
      break;
    case "delete": deleteById(id); break;
    case "cal-prev": shiftCalendar(-1); break;
    case "cal-next": shiftCalendar(1); break;
    case "cal-today":
      ui.historyMonth = null;
      ui.historyDate = null;
      render();
      break;
    case "cal-day": {
      const recs = historyForDate(el.dataset.date);
      if (recs.length === 1) {
        ui.summaryId = recs[0].id;
        ui.view = "summary";
      } else {
        ui.historyDate = el.dataset.date;
      }
      render();
      break;
    }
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
    case "timer-task": {
      const found = findUnit(t.value);
      const goal = $("#timer-goal");
      if (found && found.unit.estimateMinutes && goal) goal.value = found.unit.estimateMinutes;
      break;
    }
    case "deadline-date": {
      const item = findItem(id);
      if (!item) break;
      const hadNone = !item.deadlineDate;
      item.deadlineDate = t.value || null;
      if (!item.deadlineDate) {
        item.deadlineTime = null;
        item.reminders = [];
        saveState();
        render();
      } else if (hadNone) {
        if (!item.reminders.length) item.reminders = [newReminder(item, defaultReminderMinutes(item))];
        saveState();
        render();
      } else {
        rearmReminders(item);
        saveState();
        updateDeadlineDerived(id);
      }
      break;
    }
    case "deadline-time": {
      const item = findItem(id);
      if (!item) break;
      item.deadlineTime = t.value || null;
      rearmReminders(item);
      saveState();
      updateDeadlineDerived(id);
      break;
    }
    case "rem-select": {
      const custom = $(`#rem-custom-${id}`);
      if (custom) custom.classList.toggle("hidden", t.value !== "custom");
      break;
    }
    case "sort-mode":
      state.settings.sort = t.value === "added" ? "added" : "deadline";
      saveState();
      render();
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
    const date = $("#new-date");
    const time = $("#new-time");
    addItem(text, date ? date.value : "", time ? time.value : "");
    if (date && date.value) requestNotifyPermission();
    ui.focusSelector = "#new-item";
  } else if (form.dataset.form === "add-step") {
    addStep(form.dataset.id, text);
    ui.focusSelector = `[data-step-input="${form.dataset.id}"]`;
  }
  render();
});

document.addEventListener("keydown", (e) => {
  const data = e.target.dataset || {};
  if (data.noteInput) {
    if (e.key === "Escape") {
      ui.noteEditId = null;
      ui.noteDraft = null;
      render();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveNote(data.noteInput);
    }
    return;
  }
  const id = data.editInput;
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

// The stopwatch ticks once a second.
setInterval(timerTick, 1000);

// Reminders: check every 30 seconds, and whenever you come back to the tab.
setInterval(() => { checkReminders(); refreshDueLabels(); }, 30000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { checkReminders(); refreshDueLabels(); }
});
checkReminders();

render();