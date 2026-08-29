'use strict';

const { Plugin, ItemView, PluginSettingTab, Setting, Platform, Notice, MarkdownRenderChild, Modal, FuzzySuggestModal, TFile, moment } = require('obsidian');

// Optional timezone override (minutes). null = device local. Set from
// settings so day boundaries follow a chosen zone while travelling.
let TZ_OFFSET_MIN = null;
function hrNow() { return TZ_OFFSET_MIN == null ? moment() : moment().utcOffset(TZ_OFFSET_MIN); }

/* ── Constants ──────────────────────────────────────────────── */
const VIEW_TYPE_DASHBOARD  = 'habit-dashboard-view';
const DATE_FMT             = 'YYYY-MM-DD';
const SLOT_BUFFER_MINS     = 5;   // grace window around a slot's edges
const SLOT_EXPAND_MINS     = 10;  // how early a card expands before a slot starts
const MAX_GLOBAL_TOASTS    = 8;
const MISSED_DAYS_CAP      = 90;
const BASE_XP               = 1;
const STREAK_BONUS_PER_DAY  = 0.03;
const STREAK_BONUS_CAP_DAYS = 100;
const CHAIN_BONUS_PER_LINK  = 0.05; // +5% XP per prior sub-habit a chain link required

// Completion history is packed into a bitmap (1 bit/day) for calendar
// display only; streak math never reads it.
const BITMAP_WINDOW_DAYS   = 128;
const REBASE_SLACK         = 30;
const BITMAP_BYTES         = Math.ceil((BITMAP_WINDOW_DAYS + REBASE_SLACK) / 8);

// Old frontmatter keys auto-deleted on load (complete_instances is migrated
// separately in ensureHabitFormat before removal).
const RETIRED_FM_KEYS = ['timesToday', 'subExternal', 'penaltyStreak'];

const DEFAULT_SETTINGS = {
  habitFolder:   'habits/(00) base',
  cooldownStart: '22:30',
  cooldownEnd:   '05:30',
  // Water bonus: continuous, not a threshold. Bonus multiplier is
  // 1 + (water / waterScale), capped at waterCapMult so a data-entry typo
  // can't blow up the multiplier. Daily note path is
  // dailyNoteFolder + today's date in dailyNoteFormat.
  waterEnabled:    false,
  dailyNoteFolder: '',
  dailyNoteFormat: 'YYYY-MM-DD',
  waterProperty:   'water',
  waterScale:      1000,
  waterCapMult:    4,
  // Non-negotiables: up to 3 sub-habits (stored as "habitPath::slotIndex").
  // If any is still incomplete 1h after cooldown starts, that day's earned XP
  // is wiped from every habit.
  nonNegotiables: [],
  // Timezone override in hours (e.g. -5, 9, 5.5). '' = device local.
  tzOffset: '',
  // Flex Mode: a planned date range (must start >=7 days out, set in
  // Settings) during which late/off-window check-ins keep the streak
  // bonus instead of forgoing it — for travel, not same-day excuses.
  flexStart: '',
  flexEnd:   '',
};

/* ── Required frontmatter fields auto-added on load ─────────── */
// Any missing key gets the corresponding default written back to the file.
const REQUIRED_FM = {
  title:              null,   // filled from file.basename if missing
  icon:               '❓',
  target:             [0,1,2,3,4,5,6],
  level:              1,
  xp:                 0,
  slotsDoneToday:     [],
  // Compact streak state — plain scalars, not a date ledger. See
  // "Streak engine" below for why this is enough on its own.
  streakCurrent:      0,
  streakBest:         0,
  lastCompletedDate:  null,
  totalCompletions:   0,
};
// bitmapEpoch / completionBitmap are handled outside REQUIRED_FM because
// their default depends on today's date, not a fixed value (see
// ensureHabitFormat).

/* ── Time validation ────────────────────────────────────────── */
function isValidTime(str) {
  if (!/^\d{1,2}:\d{2}$/.test(str)) return false;
  const [h, m] = str.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

// Canonicalize a sub-habit time to 'any' | 'chain' | 'HH:MM' | 'HH:MM-HH:MM'.
const padTime = t => { const [h, m] = t.split(':'); return `${h.padStart(2, '0')}:${m}`; };
function normalizeSlotTime(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '' || s === 'any') return 'any';
  if (s === 'chain') return 'chain';
  if (s.includes('-')) {
    const [a, b] = s.split('-').map(x => x.trim());
    return `${padTime(a)}-${padTime(b)}`;
  }
  return padTime(s);
}
// Returns an error string if the time is invalid, else null.
function validateSlotTime(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '' || s === 'any' || s === 'chain') return null;
  if (s.includes('-')) {
    const parts = s.split('-').map(x => x.trim());
    if (parts.length !== 2 || !isValidTime(parts[0]) || !isValidTime(parts[1])) return 'Use HH:MM-HH:MM';
    if (padTime(parts[0]) >= padTime(parts[1])) return 'Start must be before end';
    return null;
  }
  return isValidTime(s) ? null : 'Use HH:MM, a range, "any", or "chain"';
}

/* ── XP engine ──────────────────────────────────────────────── */
function xpForLevel(level) {
  return Math.max(1, Math.round((4 * level ** 3) / 5));
}

// A press earns base XP; being on-time (not `penalty`) adds a streak bonus.
// Late/off-window presses simply don't get the bonus — nothing is ever
// subtracted here.
function xpPerPress(streak, penalty = false) {
  if (penalty) return BASE_XP;
  const mult = 1 + Math.min(streak, STREAK_BONUS_CAP_DAYS) * STREAK_BONUS_PER_DAY;
  return Math.round(BASE_XP * mult * 10) / 10;
}

function applyXP(stat, delta) {
  let { xp, level } = stat;
  xp += delta;
  while (xp >= xpForLevel(level)) { xp -= xpForLevel(level); level++; }
  while (xp < 0 && level > 1)     { level--; xp += xpForLevel(level); }
  stat.xp    = Math.round(Math.max(0, xp) * 10) / 10;
  stat.level = level;
}

// Same curve, applied to the monthly counters instead of the lifetime ones.
function applyMonthlyXP(liveState, delta) {
  const stat = { xp: liveState.monthlyXp, level: liveState.monthlyLevel };
  applyXP(stat, delta);
  liveState.monthlyXp    = stat.xp;
  liveState.monthlyLevel = stat.level;
}

/* Note: XP/level are no longer recomputed by replaying full history on
   every load. That approach required complete_instances to hold every
   completion since day one — incompatible with a bounded history window,
   and it shared the same "trust a possibly-incomplete snapshot" failure
   mode that caused the mobile data-loss bug. level/xp are now trusted as
   persisted values, updated incrementally at check-in time only (see
   HabitDashboardView._press). */

/* ── Streak engine ──────────────────────────────────────────────
   Streaks are no longer derived by scanning a stored list of dates.
   Each habit persists just four scalars — streakCurrent, streakBest,
   lastCompletedDate, totalCompletions — updated incrementally at
   check-in time (bumpStreakOnComplete), mirroring how XP/level already
   work. Reading the *current* streak back out is pure date arithmetic
   against those scalars (currentStreakDisplay), and "days missed" is
   just the scheduled-day gap since lastCompletedDate (countMissedDays).
   None of this needs a per-day ledger on disk. ────────────────── */

// The most recent day before `dateStr` that the habit is scheduled on.
function previousScheduledDate(dateStr, activeDays, lookback = 14) {
  let cursor = moment(dateStr, DATE_FMT).subtract(1, 'day');
  for (let i = 0; i < lookback; i++) {
    if (activeDays.includes(cursor.day())) return cursor.format(DATE_FMT);
    cursor.subtract(1, 'day');
  }
  return null;
}

// Read-time only — never writes anything. A streak counts as "current"
// only if the habit was completed today or on its last scheduled day;
// otherwise it's displayed as lapsed (0) until the next check-in
// persists a fresh streakCurrent via bumpStreakOnComplete.
function currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, todayKey) {
  if (!streakCurrent || !lastCompletedDate) return 0;
  if (lastCompletedDate === todayKey) return streakCurrent;
  return lastCompletedDate === previousScheduledDate(todayKey, activeDays) ? streakCurrent : 0;
}

// Called once per habit per day, exactly when all of that day's slots
// become complete (see _press). Mutates the passed-in state object.
function bumpStreakOnComplete(state, activeDays, todayKey) {
  if (state.lastCompletedDate === todayKey) return; // already counted today
  const prevScheduled = previousScheduledDate(todayKey, activeDays);
  state.streakCurrent      = (state.lastCompletedDate === prevScheduled) ? state.streakCurrent + 1 : 1;
  state.lastCompletedDate  = todayKey;
  state.streakBest         = Math.max(state.streakBest || 0, state.streakCurrent);
  state.totalCompletions   = (state.totalCompletions || 0) + 1;
}

// Gap since the last completion, restricted to scheduled days — capped
// the same way the old scan was, but without touching any stored array.
function countMissedDays(activeDays, lastCompletedDate, todayKey) {
  if (!lastCompletedDate) return 0;
  let cursor = moment(lastCompletedDate, DATE_FMT).add(1, 'day');
  const today = moment(todayKey, DATE_FMT);
  let missed = 0;
  while (cursor.isBefore(today, 'day') && missed < MISSED_DAYS_CAP) {
    if (activeDays.includes(cursor.day())) missed++;
    cursor.add(1, 'day');
  }
  return missed;
}

/* ── Completion bitmap (display-only cache) ─────────────────────
   1 bit per day, packed into a hex string, purely to feed the calendar
   view / heatmap / frequency graph. Streak correctness never depends
   on this — if it's ever lost or corrupted, streaks are unaffected;
   only the visual history is blank until new check-ins repopulate it. */
function hexToBytes(hex, minLength = 0) {
  const pairs = Math.floor((hex?.length || 0) / 2);
  const bytes = new Uint8Array(Math.max(minLength, pairs));
  for (let i = 0; i < pairs; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
  return bytes;
}
function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function bitmapToSet(hex, epoch) {
  const set = new Set();
  if (!hex || !epoch || !moment(epoch, DATE_FMT).isValid()) return set;
  const bytes = hexToBytes(hex);
  const start = moment(epoch, DATE_FMT);
  for (let i = 0; i < bytes.length * 8; i++) {
    if ((bytes[i >> 3] >> (7 - (i % 8))) & 1) set.add(start.clone().add(i, 'days').format(DATE_FMT));
  }
  return set;
}

function setToBitmap(dateSet, epoch, sizeBytes = BITMAP_BYTES) {
  const bytes = new Uint8Array(sizeBytes);
  const start = moment(epoch, DATE_FMT);
  for (const d of dateSet) {
    const idx = moment(d, DATE_FMT).diff(start, 'days');
    if (idx >= 0 && idx < bytes.length * 8) bytes[idx >> 3] |= (1 << (7 - (idx % 8)));
  }
  return bytesToHex(bytes);
}

// Marks todayKey done in the bitmap, rebasing the epoch if it has drifted.
function markBitmapDone(hex, epoch, todayKey) {
  let curEpoch = epoch, curHex = hex || '';
  if (!curEpoch) curEpoch = todayKey;
  let idx = moment(todayKey, DATE_FMT).diff(moment(curEpoch, DATE_FMT), 'days');
  if (idx < 0 || idx >= BITMAP_WINDOW_DAYS + REBASE_SLACK) {
    const carried = bitmapToSet(curHex, curEpoch);
    curEpoch = moment(todayKey, DATE_FMT).subtract(BITMAP_WINDOW_DAYS - 1, 'days').format(DATE_FMT);
    curHex   = setToBitmap(carried, curEpoch);
    idx      = moment(todayKey, DATE_FMT).diff(moment(curEpoch, DATE_FMT), 'days');
  }
  const bytes = hexToBytes(curHex, BITMAP_BYTES);
  bytes[idx >> 3] |= (1 << (7 - (idx % 8)));
  return { bitmapEpoch: curEpoch, completionBitmap: bytesToHex(bytes) };
}

/* ── Overall streak + heatmap ───────────────────────────────── */
function calcOverallData(habits) {
  const completedMap = {};
  for (const h of habits)
    for (const d of h.instances) {
      if (!completedMap[d]) completedMap[d] = new Set();
      completedMap[d].add(h.file.basename);
    }

  const fractionDoneOn = dateStr => {
    const scheduled = habits.filter(h => h.activeDays.includes(moment(dateStr).day()));
    if (!scheduled.length) return null;
    const done = completedMap[dateStr] ?? new Set();
    return scheduled.filter(h => done.has(h.file.basename)).length / scheduled.length;
  };

  let streak = 0;
  let cursor = hrNow().startOf('day');
  if (fractionDoneOn(cursor.format(DATE_FMT)) === 1) { streak++; cursor.subtract(1,'day'); }
  else cursor.subtract(1,'day');
  for (let i = 0; i < BITMAP_WINDOW_DAYS; i++) {
    if (!habits.some(h => h.activeDays.includes(cursor.day()))) { cursor.subtract(1,'day'); continue; }
    if (fractionDoneOn(cursor.format(DATE_FMT)) === 1) { streak++; cursor.subtract(1,'day'); }
    else break;
  }
  return { streak, fractionDoneOn };
}

function pooledLevel(habits, xpKey, levelKey) {
  let totalXP = 0;
  for (const h of habits) {
    let raw = h[xpKey];
    for (let l = 1; l < h[levelKey]; l++) raw += xpForLevel(l);
    totalXP += raw;
  }
  let level = 1, pool = totalXP;
  while (pool >= xpForLevel(level)) { pool -= xpForLevel(level); level++; }
  return { level, xp: Math.round(pool), xpNeeded: xpForLevel(level) };
}
function calcOverallLevel(habits) { return pooledLevel(habits, 'xp', 'level'); }
function calcOverallMonthlyLevel(habits) { return pooledLevel(habits, 'monthlyXp', 'monthlyLevel'); }

/* ── Cooldown helpers ───────────────────────────────────────── */
function momentInCooldown(m, settings) {
  if (!isValidTime(settings.cooldownStart) || !isValidTime(settings.cooldownEnd)) return false;
  const start = moment(settings.cooldownStart, 'HH:mm');
  const end   = moment(settings.cooldownEnd,   'HH:mm');
  if (start.isAfter(end)) return m.isSameOrAfter(start) || m.isSameOrBefore(end);
  return m.isSameOrAfter(start) && m.isSameOrBefore(end);
}

function isInCooldown(settings) {
  return momentInCooldown(hrNow(), settings);
}

/*
  Cooldown interaction model (per-slot, not per-habit):

  During the cooldown window, ONLY sub-habits (slots) whose own scheduled
  time falls inside that window can be checked in. Everything else is
  locked until cooldown ends:
    - all-day / timeless ('any') slots  → locked (they have no cooldown time)
    - timed slots outside the window    → locked
    - timed slots inside the window     → the "wind-down" sub-habits; unlocked

  So a habit that mixes, say, a 07:30 slot and a 23:50 slot is a wind-down
  habit (it HAS a cooldown slot), but during cooldown only its 23:50 slot
  is interactable — the 07:30 one stays locked.

  isWindDown here just means "has at least one slot in the cooldown window",
  used for the 🌙 indicator; the actual gating is done per-slot in
  slotInteractability.
*/
function isWindDown(h, settings) {
  if (h.timeless) return false;
  const timedSlots = h.slots.filter(sl => sl.type !== 'any');
  if (!timedSlots.length) return false;
  return timedSlots.some(sl => slotOverlapsCooldown(sl, settings));
}

function slotOverlapsCooldown(slot, settings) {
  if (slot.type === 'point') {
    const [hr, mn] = slot.raw.split(':').map(Number);
    const t = hrNow().startOf('day').add(hr,'hours').add(mn,'minutes');
    return momentInCooldown(t, settings);
  }
  if (slot.type === 'range') {
    const [sh, sm] = slot.startStr.split(':').map(Number);
    const [eh, em] = slot.endStr.split(':').map(Number);
    const mid = hrNow().startOf('day')
      .add(Math.floor((sh*60+sm + eh*60+em)/2), 'minutes');
    return momentInCooldown(mid, settings);
  }
  return false;
}

/*
  Whole-habit gate (used for the compact pill / timeless rows):
  - Outside cooldown: always interactable.
  - During cooldown:  interactable only if the habit has at least one slot
                      inside the cooldown window (i.e. it's a wind-down
                      habit). All-day/timeless habits are therefore locked.
  Per-slot enforcement (which specific slot) is done in slotInteractability.
*/
function habitInteractable(h, settings) {
  if (!isInCooldown(settings)) return { allowed: true, penalty: false };
  if (h.timeless)              return { allowed: false, penalty: false };
  const timedSlots = h.slots.filter(sl => sl.type !== 'any');
  const hasCooldownSlot = timedSlots.some(sl => slotOverlapsCooldown(sl, settings));
  return { allowed: hasCooldownSlot, penalty: false };
}

// Flex Mode: a planned date range where late/off-window check-ins keep the
// streak bonus. Must be set >=7 days ahead (enforced in settings), so it's
// for travel planned in advance, not a same-day excuse.
function isFlexModeActive(settings) {
  const { flexStart, flexEnd } = settings;
  if (!flexStart || !flexEnd) return false;
  const today = hrNow().format(DATE_FMT);
  return today >= flexStart && today <= flexEnd;
}

// Chain gating: a 'chain' slot is locked until every sub-habit listed
// before it (any type, by editor order) is done today. Independent of
// cooldown/time-of-day entirely — a released chain link is always
// checkable regardless of the hour.
function isChainUnlocked(h, slotIdx, doneSlotsSet) {
  for (let i = 0; i < slotIdx; i++) {
    const prior = h.slots[i];
    if (!prior) continue;
    const key = prior.raw ?? `${prior.type}${i}`;
    if (!doneSlotsSet.has(key)) return false;
  }
  return true;
}

// Single entry point for "can this specific slot be pressed right now".
// Chain gating is checked first and unconditionally (never routed through
// cooldown logic); everything else falls through to the existing
// habit-level (timeless) or per-slot (timed) rules.
function fullSlotGate(h, slot, slotIdx, doneSlotsSet, settings) {
  if (slot.type === 'chain' && !isChainUnlocked(h, slotIdx, doneSlotsSet)) {
    return { allowed: false, penalty: false, locked: true };
  }
  if (h.timeless) {
    const gate = habitInteractable(h, settings);
    return { allowed: gate.allowed, penalty: false, locked: false };
  }
  return slotInteractability(slot, h, settings);
}

function slotInteractability(slot, h, settings) {
  if (!isInCooldown(settings)) {
    // Normal daytime behaviour: any/chain slots can always be logged (once
    // unlocked); a timed slot logged outside its window just forgoes the
    // streak bonus, unless Flex Mode is active.
    if (slot.type === 'any' || slot.type === 'chain') return { allowed: true, penalty: false };
    const inWindow = getSlotState(slot).state === 'active' || isFlexModeActive(settings);
    return { allowed: true, penalty: !inWindow };
  }
  // During cooldown: only this slot's own cooldown overlap matters.
  // All-day/chain slots never overlap the window, so they're locked.
  if (slot.type === 'any' || slot.type === 'chain') return { allowed: false, penalty: false };
  if (slotOverlapsCooldown(slot, settings)) return { allowed: true, penalty: false };
  return { allowed: false, penalty: false };
}

/* ── Slot parsing ───────────────────────────────────────────── */
function parseSlots(fm) {
  const pt  = fm.plannedTime;
  const sub = Array.isArray(fm.subHabits)   ? fm.subHabits.map(String) : [];
  // Read defensively: a hand-edit that desyncs array lengths degrades to a
  // safe default rather than throwing.
  const act = Array.isArray(fm.subAction)   ? fm.subAction   : [];
  const meta = i => ({ action: typeof act[i] === 'string' ? act[i] : '' });

  if (pt == null || pt === 'any') {
    return { timeless: true, slots: [{ type: 'any', name: sub[0] ?? '', ...meta(0) }], timesPerDay: 1 };
  }

  const ptArr = Array.isArray(pt) ? pt : [pt];
  const slots = ptArr.map((entry, i) => {
    const s = String(entry), name = sub[i] ?? '', m = meta(i);
    if (s === 'any') return { type: 'any', name, ...m };
    if (s === 'chain') return { type: 'chain', name, ...m };
    if (/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(s)) {
      const [startStr, endStr] = s.split('-');
      return { type: 'range', raw: s, startStr, endStr, name, ...m };
    }
    if (/^\d{1,2}:\d{2}$/.test(s)) return { type: 'point', raw: s, name, ...m };
    return { type: 'any', name, ...m };
  });
  // A habit is "timeless" (no clock-based schedule) if it has no point/range
  // slots — 'any' and 'chain' slots have no time of their own.
  return { timeless: slots.every(s => s.type === 'any' || s.type === 'chain'), slots, timesPerDay: slots.length };
}

// Sub-habit action: 'url:…' | 'note:LinkText' | 'cmd:command-id' | '' (none).
function runSubHabitAction(app, action) {
  const a = String(action || '');
  const i = a.indexOf(':');
  if (i < 0) return;
  const kind = a.slice(0, i), val = a.slice(i + 1).trim();
  if (!val) return;
  if (kind === 'url')  window.open(val, '_blank');
  else if (kind === 'note') app.workspace.openLinkText(val, '', false);
  else if (kind === 'cmd')  app.commands.executeCommandById(val);
}
function actionLabel(action) {
  const a = String(action || '');
  const i = a.indexOf(':');
  if (i < 0) return '';
  return { url: '🔗', note: '📄', cmd: '⚡' }[a.slice(0, i)] || '';
}

/* ── Slot state ─────────────────────────────────────────────── */
function rangeSlotState(startStr, endStr) {
  const [sh,sm] = startStr.split(':').map(Number);
  const [eh,em] = endStr.split(':').map(Number);
  const now   = hrNow();
  const start = hrNow().startOf('day').add(sh,'hours').add(sm,'minutes');
  const end   = hrNow().startOf('day').add(eh,'hours').add(em,'minutes');
  const toStart = start.diff(now,'minutes');
  const toEnd   = end.diff(now,'minutes');
  if (toEnd   < -SLOT_BUFFER_MINS)                             return { state:'past',   minsUntilStart: toStart };
  if (toStart <= SLOT_BUFFER_MINS && toEnd >= -SLOT_BUFFER_MINS) return { state:'active', minsUntilStart: toStart };
  if (toStart >  SLOT_BUFFER_MINS && toStart <= SLOT_EXPAND_MINS) return { state:'soon',   minsUntilStart: toStart };
  return { state:'later', minsUntilStart: toStart };
}

function pointSlotState(timeStr) {
  const [h,m] = timeStr.split(':').map(Number);
  const mins  = hrNow().startOf('day').add(h,'hours').add(m,'minutes').diff(hrNow(),'minutes');
  if (mins >= -30 && mins <= 0)            return { state:'active', minsUntilStart: mins };
  if (mins > 0 && mins <= SLOT_EXPAND_MINS) return { state:'soon',   minsUntilStart: mins };
  if (mins > SLOT_EXPAND_MINS)             return { state:'later',  minsUntilStart: mins };
  return { state:'past', minsUntilStart: mins };
}

function getSlotState(slot) {
  if (slot.type === 'range') return rangeSlotState(slot.startStr, slot.endStr);
  if (slot.type === 'point') return pointSlotState(slot.raw);
  return { state: 'any', minsUntilStart: 0 };
}

function formatCountdown(mins) {
  if (mins <= 0)  return 'now';
  if (mins < 60)  return `in ${mins}m`;
  return `in ${Math.floor(mins/60)}h ${mins%60}m`;
}

/* ── DOM helpers ────────────────────────────────────────────── */
// Obsidian's .createEl() only exists on nodes already in its DOM tree.
// These helpers attach a compatible shim so builder functions work
// regardless of how their root element was created.
function _shimCreateEl(el) {
  if (el.createEl) return el;
  el.createEl = (tag, opts = {}) => {
    const child = document.createElement(tag);
    if (opts.cls)  child.className   = opts.cls;
    if (opts.text) child.textContent = opts.text;
    if (opts.attr) Object.entries(opts.attr).forEach(([k,v]) => child.setAttribute(k,v));
    _shimCreateEl(child);
    el.appendChild(child);
    return child;
  };
  return el;
}
function domEl(tag, cls = '') {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  return _shimCreateEl(el);
}

// Wires a compact↔expanded card: hover (desktop) or tap (mobile) expands
// `expandEl` and hides `compactEl`; leaving collapses. renderExpanded(collapse)
// fills the expand element and receives the collapse fn for its own use.
function wireHoverExpand(wrapper, compactEl, expandEl, renderExpanded) {
  let expanded = false;
  const collapse = () => {
    if (!expanded) return;
    expanded = false;
    expandEl.classList.remove('visible');
    compactEl.classList.remove('hidden');
    setTimeout(() => expandEl.empty(), 520);
  };
  const expand = () => {
    if (expanded) return;
    expanded = true;
    renderExpanded(collapse);
    compactEl.classList.add('hidden');
    requestAnimationFrame(() => expandEl.classList.add('visible'));
  };
  if (Platform.isMobileApp) {
    compactEl.addEventListener('click', () => (expanded ? collapse() : expand()));
  } else {
    let hoverTimer, leaveTimer;
    wrapper.addEventListener('mouseenter', () => { clearTimeout(leaveTimer); hoverTimer = setTimeout(expand, 100); });
    wrapper.addEventListener('mouseleave', () => {
      clearTimeout(hoverTimer);
      if (!expanded) return;
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => { if (expanded && !wrapper.matches(':hover')) collapse(); }, 150);
    });
  }
  return { expand, collapse, isExpanded: () => expanded };
}

/* ── Date helpers ───────────────────────────────────────────── */
function normalizeDates(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(
    arr.map(d => moment(d)).filter(m => m.isValid()).map(m => m.format(DATE_FMT))
  )];
}

function countInRange(instances, start, end) {
  return instances.filter(d => moment(d).isBetween(start, end, null, '[]')).length;
}

/* ── Visual helpers ─────────────────────────────────────────── */
function spawnPulse(px, py) {
  const el = document.createElement('div');
  el.style.cssText = `position:fixed;left:${px-15}px;top:${py-15}px;width:30px;height:30px;
    border-radius:50%;background:var(--hr-accent);pointer-events:none;
    animation:habit-pulse .45s ease-out forwards;z-index:9999;`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 500);
}

const _viewToastQueues = new WeakMap();
function spawnXPToast(anchorEl, text, color = 'var(--hr-accent)', view = null) {
  const host = anchorEl?.closest?.('.habit-xp-toast-host');
  if (host) {
    const t = document.createElement('span');
    Object.assign(t, { className: 'habit-xp-toast-inline', textContent: text });
    t.style.color = color;
    host.appendChild(t);
    setTimeout(() => t.classList.add('fade'), 500);
    setTimeout(() => t.remove(), 1400);
  }
  const bar = document.querySelector('.habit-streak-bar');
  if (!bar) return;
  if (!_viewToastQueues.has(view)) _viewToastQueues.set(view, []);
  const queue = _viewToastQueues.get(view);
  if (queue.length >= MAX_GLOBAL_TOASTS) queue.shift()?.remove();
  const rect = bar.getBoundingClientRect();
  const g = document.createElement('div');
  g.className = 'habit-xp-toast-global';
  g.textContent = text;
  g.style.cssText = `top:${rect.bottom + 4 + queue.length*24}px;color:${color};`;
  document.body.appendChild(g);
  queue.push(g);
  setTimeout(() => g.classList.add('fade'), 500);
  setTimeout(() => { g.remove(); const i = queue.indexOf(g); if (i !== -1) queue.splice(i,1); }, 1400);
}

function animateCardDone(cardEl, onFinished) {
  // onFinished must run exactly once even if the card detaches mid-animation,
  // else _animating stays pinned and future refreshes freeze.
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    try { onFinished?.(); } catch (err) { console.error('[HabitRadar] done-anim finish error:', err); }
  };

  if (!cardEl || !cardEl.isConnected) { finish(); return; }

  const step = fn => () => { if (cardEl.isConnected) fn(); };
  cardEl.style.overflow = 'hidden';

  // Start the flip on the next frame. If this handler fires right after a
  // re-render re-attached the card, kicking off on rAF makes the browser
  // reliably pick up the class change as an animation instead of dropping it.
  requestAnimationFrame(() => { if (cardEl.isConnected) cardEl.classList.add('habit-card-flip'); });

  setTimeout(step(() => {
    cardEl.innerHTML = `<div class="habit-card-done-face">Done! ✓</div>`;
    cardEl.classList.replace('habit-card-flip', 'habit-card-flip-back');
  }), 320);
  setTimeout(step(() => cardEl.classList.add('habit-card-collapsing')), 1300);
  // Always fire — even if the card was detached — so the guard is released.
  setTimeout(finish, 1800);
}

/* ── Data layer ─────────────────────────────────────────────── */

// processFrontMatter with retries+backoff to survive transient iCloud locks.
async function safeProcessFrontMatter(app, file, mutator, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    try {
      await app.fileManager.processFrontMatter(file, mutator);
      return true;
    } catch (err) {
      if (i === attempts - 1) {
        console.error(`[HabitRadar] processFrontMatter failed for ${file.path} after ${attempts} attempts:`, err);
        return false;
      }
      await new Promise(r => setTimeout(r, 250 * (i + 1)));
    }
  }
  return false;
}

async function ensureHabitFormat(app, file, fm, basename, backups) {
  // Decide what's missing from the LIVE frontmatter (f), not the cache,
  // which can be stale right after a sync and would overwrite real data.
  let appliedMissing = null;
  let removedAny     = false;
  const backup = backups?.[file.path] ?? null;

  const ok = await safeProcessFrontMatter(app, file, f => {
    // One-time migration: fold the legacy complete_instances date ledger
    // into the new counters + bitmap before the key is dropped below.
    if (Array.isArray(f.complete_instances) && f.streakCurrent === undefined) {
      const dates      = normalizeDates(f.complete_instances).sort();
      const activeDays = (Array.isArray(f.target) ? f.target : [f.target ?? 0]).map(Number);
      let streakCurrent = 0, streakBest = 0, lastCompletedDate = null;
      for (const d of dates) {
        const prev = previousScheduledDate(d, activeDays);
        streakCurrent = (lastCompletedDate === prev) ? streakCurrent + 1 : 1;
        lastCompletedDate = d;
        streakBest = Math.max(streakBest, streakCurrent);
      }
      f.streakCurrent     = streakCurrent;
      f.streakBest        = streakBest;
      f.lastCompletedDate = lastCompletedDate;
      f.totalCompletions  = dates.length;
      f.bitmapEpoch        = dates.length ? dates[0] : basename && hrNow().format(DATE_FMT);
      f.completionBitmap   = setToBitmap(new Set(dates), f.bitmapEpoch);
    }

    const missing = {};
    for (const [key, def] of Object.entries(REQUIRED_FM)) {
      if (f[key] === undefined || f[key] === null) {
        // Prefer the data.json backup over a default so fields self-heal.
        const fromBackup = backup && backup[key] !== undefined && backup[key] !== null;
        missing[key] = key === 'title' ? basename : (fromBackup ? backup[key] : def);
      }
    }
    if (Object.keys(missing).length) { Object.assign(f, missing); appliedMissing = missing; }

    if (!f.bitmapEpoch && backup?.bitmapEpoch) { f.bitmapEpoch = backup.bitmapEpoch; appliedMissing = { ...appliedMissing, bitmapEpoch: backup.bitmapEpoch }; }
    if (!f.completionBitmap && backup?.completionBitmap) { f.completionBitmap = backup.completionBitmap; appliedMissing = { ...appliedMissing, completionBitmap: backup.completionBitmap }; }

    for (const key of RETIRED_FM_KEYS) {
      if (key in f) { delete f[key]; removedAny = true; }
    }
    if ('complete_instances' in f) { delete f.complete_instances; removedAny = true; }
  });

  if (ok && appliedMissing) Object.assign(fm, appliedMissing); // keep local copy in sync for the rest of loadHabitData
  if (ok && removedAny) { delete fm.complete_instances; for (const key of RETIRED_FM_KEYS) delete fm[key]; }
}

async function loadHabitData(app, file, backups) {
  const fm    = { ...(app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
  const today = hrNow().format(DATE_FMT);

  await ensureHabitFormat(app, file, fm, file.basename, backups);

  const activeDays = (Array.isArray(fm.target) ? fm.target : [fm.target ?? 0]).map(Number);
  const { timeless, slots, timesPerDay } = parseSlots(fm);

  // Decoded purely for calendar/heatmap/frequency display — never written
  // back here. No load-time write means opening the dashboard can never by
  // itself trigger the kind of file rewrite that risks a sync race.
  const bitmapHex   = fm.completionBitmap || '';
  const bitmapEpoch = fm.bitmapEpoch || null;
  const instanceSet = bitmapToSet(bitmapHex, bitmapEpoch);
  const instances   = [...instanceSet];

  // level/xp/streak counters are all trusted as persisted — updated
  // incrementally at check-in time (see _press) rather than recomputed by
  // replaying history.
  let level = Number(fm.level);
  if (!Number.isFinite(level) || level < 1) level = 1;
  let xp = Number(fm.xp);
  if (!Number.isFinite(xp) || xp < 0) xp = 0;

  let streakCurrent = Number(fm.streakCurrent);
  if (!Number.isFinite(streakCurrent) || streakCurrent < 0) streakCurrent = 0;
  let streakBest = Number(fm.streakBest);
  if (!Number.isFinite(streakBest) || streakBest < 0) streakBest = 0;
  const lastCompletedDate = fm.lastCompletedDate ?? null;
  let totalCompletions = Number(fm.totalCompletions);
  if (!Number.isFinite(totalCompletions) || totalCompletions < 0) totalCompletions = 0;

  // Monthly level/XP: a second, parallel ledger that resets each calendar
  // month (by stamp, like slotsDoneToday/xpToday — no reset job needed).
  // The non-negotiable wipe lands here only; xp/level above is never
  // touched by a penalty, so it's a safe lifetime record.
  const monthKey = hrNow().format('YYYY-MM');
  const monthCurrent = fm.monthlyPeriod === monthKey;
  let monthlyLevel = monthCurrent ? Number(fm.monthlyLevel) : 1;
  if (!Number.isFinite(monthlyLevel) || monthlyLevel < 1) monthlyLevel = 1;
  let monthlyXp = monthCurrent ? Number(fm.monthlyXp) : 0;
  if (!Number.isFinite(monthlyXp) || monthlyXp < 0) monthlyXp = 0;

  // slotsDoneToday is only valid for the current calendar day.
  const storedDate     = fm.timesTodayDate ?? null;
  const isToday        = storedDate === today;
  const rawSlots       = isToday ? (fm.slotsDoneToday ?? []) : [];
  const slotsDoneToday = Array.isArray(rawSlots) ? rawSlots : [];

  // xpToday: today's contribution to the monthly pool, for the non-negotiable
  // wipe (which only ever reverses monthly XP — lifetime is never touched).
  let xpToday = (fm.xpTodayDate === today) ? Number(fm.xpToday) : 0;
  if (!Number.isFinite(xpToday) || xpToday < 0) xpToday = 0;

  // A day counts as done only when an actual check-in completed the last
  // slot (which is exactly when lastCompletedDate gets set to today). Not
  // derived from slot count, so editing sub-habit definitions can never
  // fabricate a completed day or desync the streak.
  const todayActive = activeDays.includes(moment(today).day());
  const doneToday   = todayActive && lastCompletedDate === today;

  return {
    file,
    label:      fm.title ?? file.basename,
    icon:       fm.icon  ?? '❓',
    activeDays, timeless, slots, timesPerDay,
    instanceSet, instances,   // display-only, decoded from the bitmap
    bitmapHex, bitmapEpoch,
    done:         countInRange(instances, hrNow().startOf('isoWeek'), hrNow().endOf('isoWeek')),
    lastWeekDone: countInRange(instances, hrNow().startOf('isoWeek').subtract(1,'week'), hrNow().endOf('isoWeek').subtract(1,'week')),
    streak: currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, today),
    streakCurrent, streakBest, lastCompletedDate, totalCompletions,
    missed: countMissedDays(activeDays, lastCompletedDate, today),
    level, xp, xpNeeded: xpForLevel(level),
    monthlyLevel, monthlyXp, monthlyXpNeeded: xpForLevel(monthlyLevel), monthKey,
    slotsDoneToday, xpToday,
    todayKey: today, todayActive, doneToday,
  };
}

async function loadHabits(app, folder, backups) {
  const files = app.vault.getMarkdownFiles().filter(f => f.path.startsWith(folder));
  return Promise.all(files.map(f => loadHabitData(app, f, backups)));
}

async function persistHabit(app, file, updates) {
  return safeProcessFrontMatter(app, file, fm => Object.assign(fm, updates));
}

// The frontmatter payload a completed/updated liveState persists. Shared so
// the interactive dashboard and the headless widget handler write identical
// shapes.
function habitPersistPayload(h, liveState) {
  return {
    xp:                liveState.xp,
    level:             liveState.level,
    monthlyXp:         liveState.monthlyXp,
    monthlyLevel:      liveState.monthlyLevel,
    monthlyPeriod:     liveState.monthKey,
    slotsDoneToday:    liveState.slotsDoneToday,
    timesTodayDate:    h.todayKey,
    xpToday:           liveState.xpToday,
    xpTodayDate:       h.todayKey,
    streakCurrent:     liveState.streakCurrent,
    streakBest:        liveState.streakBest,
    lastCompletedDate: liveState.lastCompletedDate,
    totalCompletions:  liveState.totalCompletions,
    bitmapEpoch:       liveState.bitmapEpoch,
    completionBitmap:  liveState.bitmapHex,
  };
}
function habitBackupPayload(h, liveState) {
  return {
    icon:              h.icon,
    streakCurrent:     liveState.streakCurrent,
    streakBest:        liveState.streakBest,
    lastCompletedDate: liveState.lastCompletedDate,
    totalCompletions:  liveState.totalCompletions,
    level:             liveState.level,
    xp:                liveState.xp,
    monthlyXp:         liveState.monthlyXp,
    monthlyLevel:      liveState.monthlyLevel,
    monthlyPeriod:     liveState.monthKey,
    bitmapEpoch:       liveState.bitmapEpoch,
    completionBitmap:  liveState.bitmapHex,
  };
}

// Builds a fresh mutable liveState from a loaded habit.
function makeLiveState(h) {
  return {
    set:               new Set(h.instanceSet),
    xp:                h.xp,
    level:             h.level,
    monthlyXp:         h.monthlyXp,
    monthlyLevel:      h.monthlyLevel,
    monthKey:          h.monthKey,
    slotsDoneToday:    [...h.slotsDoneToday],
    xpToday:           h.xpToday,
    streakCurrent:     h.streakCurrent,
    streakBest:        h.streakBest,
    lastCompletedDate: h.lastCompletedDate,
    totalCompletions:  h.totalCompletions,
    bitmapHex:         h.bitmapHex,
    bitmapEpoch:       h.bitmapEpoch,
  };
}

// Pure check-in maths: mutates liveState and returns { earned, finished }.
// multiplier scales earned XP. Caller pushes the slot key first. Every
// check-in deposits the same earned XP into both the lifetime track
// (xp/level — a permanent record, never penalized) and the monthly track
// (monthlyXp/monthlyLevel, which resets each calendar month). A missed
// streak has no XP consequence — bumpStreakOnComplete below is what resets
// it, which is the only cost of a gap.
function applyCheckin(h, liveState, penalty = false, multiplier = 1) {
  const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
  const earned = xpPerPress(streak, penalty) * multiplier;
  applyXP(liveState, earned);
  applyMonthlyXP(liveState, earned);
  liveState.xpToday = (liveState.xpToday || 0) + earned;

  const finished = liveState.slotsDoneToday.length >= h.timesPerDay;
  if (finished) {
    liveState.set.add(h.todayKey);
    bumpStreakOnComplete(liveState, h.activeDays, h.todayKey);
    const bm = markBitmapDone(liveState.bitmapHex, liveState.bitmapEpoch, h.todayKey);
    liveState.bitmapHex   = bm.completionBitmap;
    liveState.bitmapEpoch = bm.bitmapEpoch;
  }
  return { earned, finished };
}

function watchHabits(plugin, folder, onUpdate) {
  plugin.registerEvent(plugin.app.vault.on('modify', f => {
    if (f.path.startsWith(folder)) onUpdate();
  }));
}

function openHabitFile(app, file) {
  const tf = app.vault.getAbstractFileByPath(file.path);
  if (!tf) { new Notice(`Habit file not found: ${file.path}`); return; }
  const leaf = app.workspace.getMostRecentLeaf();
  if (!leaf) { new Notice('No editor pane available.'); return; }
  leaf.openFile(tf);
}

/* ── Settings tab ───────────────────────────────────────────── */
class HabitSettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Habit Radar Settings' });

    new Setting(containerEl)
      .setName('Habit folder')
      .setDesc('Vault path to the folder containing habit markdown files.')
      .addText(t => t.setPlaceholder('habits/(00) base').setValue(this.plugin.settings.habitFolder)
        .onChange(v => {
          clearTimeout(this._folderTimer);
          this._folderTimer = setTimeout(async () => {
            this.plugin.settings.habitFolder = v.trim();
            await this.plugin.saveSettings();
          }, 600);
        }));

    const makeTimeField = (name, desc, placeholder, key) => {
      let errEl = null;
      new Setting(containerEl).setName(name).setDesc(desc)
        .addText(t => {
          t.setPlaceholder(placeholder).setValue(this.plugin.settings[key]);
          t.onChange(v => {
            clearTimeout(this[`_${key}Timer`]);
            this[`_${key}Timer`] = setTimeout(async () => {
              const val = v.trim();
              errEl?.remove(); errEl = null;
              if (val && !isValidTime(val)) {
                errEl = t.inputEl.parentElement.createEl('div', {
                  text: '⚠ Use HH:mm (24h), e.g. 22:30',
                  attr: { style: 'color:var(--hr-danger);font-size:11px;margin-top:4px;' },
                });
                return;
              }
              this.plugin.settings[key] = val;
              await this.plugin.saveSettings();
            }, 600);
          });
        });
    };

    makeTimeField('Cooldown start', 'Wind-down period starts (HH:mm, 24h). During cooldown only sub-habits scheduled inside this window can be checked in.', '22:30', 'cooldownStart');
    makeTimeField('Cooldown end',   'Habits fully resume from this time (HH:mm, 24h).', '05:30', 'cooldownEnd');

    new Setting(containerEl)
      .setName('Timezone offset')
      .setDesc('Hours from UTC for day boundaries while travelling (e.g. -5, 9, 5.5). Blank = device local.')
      .addText(t => t.setPlaceholder('device local').setValue(String(this.plugin.settings.tzOffset ?? ''))
        .onChange(v => {
          clearTimeout(this._tzTimer);
          this._tzTimer = setTimeout(async () => {
            this.plugin.settings.tzOffset = v.trim();
            await this.plugin.saveSettings();
            this.plugin._refreshDashboards();
          }, 600);
        }));

    containerEl.createEl('h3', { text: 'Flex Mode' });
    containerEl.createEl('p', {
      text: 'A planned date range (must start at least a week out) during which late check-ins keep the streak bonus — for travel, not same-day excuses.',
      attr: { style: 'color:var(--text-muted);font-size:12px;margin:.2em 0 .6em;' },
    });
    const flexStartField = { value: this.plugin.settings.flexStart };
    const flexEndField   = { value: this.plugin.settings.flexEnd };
    new Setting(containerEl).setName('Flex Mode start').setDesc('YYYY-MM-DD, at least 7 days from today.')
      .addText(t => t.setPlaceholder('YYYY-MM-DD').setValue(flexStartField.value)
        .onChange(v => { flexStartField.value = v; saveFlexRange(); }));
    new Setting(containerEl).setName('Flex Mode end').setDesc('YYYY-MM-DD, on or after the start date.')
      .addText(t => t.setPlaceholder('YYYY-MM-DD').setValue(flexEndField.value)
        .onChange(v => { flexEndField.value = v; saveFlexRange(); }));
    const flexErrHost = containerEl.createEl('div', { attr: { style: 'color:var(--hr-danger);font-size:11px;margin:-8px 0 8px;' } });
    const saveFlexRange = () => {
      clearTimeout(this._flexTimer);
      this._flexTimer = setTimeout(async () => {
        flexErrHost.setText('');
        const start = flexStartField.value.trim(), end = flexEndField.value.trim();
        if (!start && !end) { this.plugin.settings.flexStart = ''; this.plugin.settings.flexEnd = ''; await this.plugin.saveSettings(); return; }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) { flexErrHost.setText('⚠ Use YYYY-MM-DD for both dates.'); return; }
        if (start > end) { flexErrHost.setText('⚠ Start must be on or before end.'); return; }
        const minStart = hrNow().add(7, 'days').format(DATE_FMT);
        if (start < minStart) { flexErrHost.setText(`⚠ Start must be at least a week out (on or after ${minStart}).`); return; }
        this.plugin.settings.flexStart = start;
        this.plugin.settings.flexEnd   = end;
        await this.plugin.saveSettings();
        this.plugin._refreshDashboards();
      }, 600);
    };

    // ── Water bonus ──
    containerEl.createEl('h3', { text: 'Water bonus' });
    containerEl.createEl('p', {
      text: "Bonus XP scales continuously with today's water: 1 + (water ÷ scale), capped at the multiplier below.",
      attr: { style: 'color:var(--text-muted);font-size:12px;margin:.2em 0 .6em;' },
    });
    const textSetting = (name, desc, key, placeholder, numeric) => new Setting(containerEl)
      .setName(name).setDesc(desc)
      .addText(t => t.setPlaceholder(placeholder || '').setValue(String(this.plugin.settings[key] ?? ''))
        .onChange(v => {
          clearTimeout(this['_t_' + key]);
          this['_t_' + key] = setTimeout(async () => {
            this.plugin.settings[key] = numeric ? (parseFloat(v) || 0) : v.trim();
            await this.plugin.saveSettings();
          }, 600);
        }));

    new Setting(containerEl)
      .setName('Enable water bonus')
      .addToggle(t => t.setValue(this.plugin.settings.waterEnabled)
        .onChange(async v => { this.plugin.settings.waterEnabled = v; await this.plugin.saveSettings(); }));
    textSetting('Daily note folder', 'Folder containing daily notes (blank = vault root).', 'dailyNoteFolder', 'e.g. Journal/Daily');
    textSetting('Daily note format', 'moment date format of the note filename.', 'dailyNoteFormat', 'YYYY-MM-DD');
    textSetting('Water property', 'Frontmatter property holding the water amount.', 'waterProperty', 'water');
    textSetting('Water scale', 'This much water = +100% XP (e.g. 1000ml).', 'waterScale', '1000', true);
    textSetting('Max multiplier', 'Bonus can never exceed this multiplier, e.g. 4 = ×4 XP max.', 'waterCapMult', '4', true);

    // ── Non-negotiables ──
    containerEl.createEl('h3', { text: 'Non-negotiables' });
    containerEl.createEl('p', {
      text: 'Pick up to 3 sub-habits. If any is still incomplete 1 hour after cooldown starts, that day\'s earned XP is wiped from every habit.',
      attr: { style: 'color:var(--text-muted);font-size:12px;margin:.2em 0 .6em;' },
    });
    const nnBox = containerEl.createEl('div', { cls: 'habit-nn-list' });
    nnBox.createEl('div', { text: 'Loading sub-habits…', attr: { style: 'color:var(--text-muted);font-size:12px;' } });
    this.plugin.listAllSubHabits().then(subs => {
      nnBox.empty();
      if (!subs.length) { nnBox.createEl('div', { text: 'No sub-habits found.', attr: { style: 'color:var(--text-muted);font-size:12px;' } }); return; }
      const selected = new Set(this.plugin.settings.nonNegotiables || []);
      subs.forEach(sub => {
        const line = nnBox.createEl('label', { cls: 'habit-nn-item' });
        const cb = line.createEl('input', { attr: { type: 'checkbox' } });
        cb.checked = selected.has(sub.key);
        line.createEl('span', { text: sub.label });
        cb.onchange = async () => {
          if (cb.checked) {
            if (selected.size >= 3) { cb.checked = false; new Notice('Pick at most 3 non-negotiables.'); return; }
            selected.add(sub.key);
          } else selected.delete(sub.key);
          this.plugin.settings.nonNegotiables = [...selected];
          await this.plugin.saveSettings();
        };
      });
    });
  }
}


/* ── Sub-habit chips (side by side) ─────────────────────────── */
function buildSubHabitChips(h, liveState, slots, doneSlots, onSegPress, opts = {}) {
  const wrap    = domEl('div', 'habit-subchips');
  const allDone = doneSlots.size >= slots.length;

  slots.forEach((slot, i) => {
    const key    = slot.raw ?? `${slot.type}${i}`;
    const isDone = doneSlots.has(key);
    const name   = slot.name || slot.raw || `Part ${i+1}`;
    const locked = slot.type === 'chain' && !isDone && !isChainUnlocked(h, i, doneSlots);

    const chip   = wrap.createEl('div', { cls: 'habit-subchip habit-xp-toast-host'
      + (isDone ? ' subchip-done' : '') + (locked ? ' subchip-locked' : '') });
    const nameEl = chip.createEl('span', { cls: 'subchip-name', text: name });
    if (slot.action && opts.app) {
      nameEl.addClass('subchip-action');
      nameEl.createEl('span', { cls: 'subchip-action-icon', text: actionLabel(slot.action) });
      nameEl.onclick = e => { e.stopPropagation(); runSubHabitAction(opts.app, slot.action); };
    }
    if (isDone) {
      chip.createEl('span', { cls: 'subchip-check', text: '✓' });
    } else if (locked) {
      chip.createEl('span', { cls: 'subchip-lock', text: '🔒' });
    } else if (onSegPress && !allDone) {
      const btn = chip.createEl('button', { cls: 'subchip-btn', text: opts.penalty ? '±' : '+' });
      btn.onclick = e => { e.stopPropagation(); onSegPress(i, btn, e, chip); };
    }
  });
  return wrap;
}

/* ── Compact row ────────────────────────────────────────────── */
function buildCompactRow(h, liveState, opts = {}) {
  const { dimmed, allDone, inactive, countdown, onPill, onLabel } = opts;
  const row = domEl('div', 'habit-compact-row' + (dimmed || inactive ? ' habit-row-dimmed' : ''));

  const R    = 14, CIRC = 2 * Math.PI * R;
  const pct  = Math.min(liveState.monthlyXp / xpForLevel(liveState.monthlyLevel), 1);
  const ring = row.createEl('div', { cls: 'habit-ring-wrap habit-ring-sm' });
  ring.innerHTML = `<svg viewBox="0 0 36 36">
    <circle cx="18" cy="18" r="${R}" fill="none" stroke="var(--hr-track)" stroke-width="3.5"/>
    <circle cx="18" cy="18" r="${R}" fill="none" stroke="var(--hr-accent)" stroke-width="3.5"
      stroke-dasharray="${(CIRC*pct).toFixed(1)} ${CIRC.toFixed(1)}"
      stroke-linecap="round" transform="rotate(-90 18 18)"/></svg>`;
  ring.createEl('div', { cls: 'habit-ring-icon', text: h.icon, attr: { style: 'font-size:14px' } });

  const lbl = row.createEl('span', { cls: 'habit-compact-label', text: h.label });
  if (onLabel) lbl.onclick = e => { e.stopPropagation(); onLabel(); };

  if (!inactive) {
    const total    = h.timesPerDay;
    const done     = liveState.slotsDoneToday.length;
    const isDone   = allDone || done >= total;
    const pillWrap = row.createEl('div', { cls: 'habit-xp-toast-host', attr: { style: 'display:flex;align-items:center;gap:4px;' } });
    const pill     = pillWrap.createEl('div', { cls: 'habit-checkin-pill habit-pill-sm' + (isDone ? ' hcp-done' : '') });

    for (let seg = 0; seg < total; seg++) {
      if (seg > 0) pill.createEl('div', { cls: 'hcp-divider' });
      const segEl = pill.createEl('div', { cls: 'hcp-segment' + (isDone ? ' hcp-done-seg' : seg < done ? ' hcp-filled' : '') });
      if (seg === 0) {
        if (isDone)       segEl.textContent = '✓';
        else if (done > 0) segEl.textContent = `${done}/${total}`;
        else {
          const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
          segEl.textContent = streak > 0 ? `+${streak}🔥` : 'Start';
        }
      }
      if (!isDone && onPill) segEl.onclick = e => { e.stopPropagation(); onPill(segEl, e, pillWrap); };
    }
  }

  if (countdown) row.createEl('div', { cls: 'habit-countdown', text: countdown });
  return row;
}

/* ── Info panel ─────────────────────────────────────────────── */
function buildInfoPanel(h, liveState, doneSlots, onSegPress, opts = {}) {
  const wrap   = domEl('div', 'habit-info-panel');
  const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
  const xpPct  = Math.min(liveState.monthlyXp / xpForLevel(liveState.monthlyLevel), 1);

  // Left: icon ring (click = open habit file), then streak, then warnings —
  // stacked vertically. The title is intentionally hidden so it can't overlap
  // the sub-habit chips; the file is reachable by clicking the icon.
  const left = wrap.createEl('div', { cls: 'habit-info-left' });
  const R = 22, CIRC = 2 * Math.PI * R;
  const ring = left.createEl('div', { cls: 'habit-ring-wrap' });
  ring.innerHTML = `<svg viewBox="0 0 60 60">
    <circle cx="30" cy="30" r="${R}" fill="none" stroke="var(--hr-track)" stroke-width="5"/>
    <circle cx="30" cy="30" r="${R}" fill="none" stroke="var(--hr-accent)" stroke-width="5"
      stroke-dasharray="${(CIRC*xpPct).toFixed(1)} ${CIRC.toFixed(1)}"
      stroke-linecap="round" transform="rotate(-90 30 30)"/></svg>`;
  ring.createEl('div', { cls: 'habit-ring-icon', text: h.icon });
  ring.createEl('div', { cls: 'habit-ring-lvl',  text: `lvl ${liveState.monthlyLevel}` });
  ring.createEl('div', { cls: 'habit-ring-lifetime', text: `all-time ${liveState.level}` });
  if (opts.app) {
    ring.addClass('habit-ring-click');
    ring.setAttribute('title', `Open ${h.label}`);
    ring.onclick = () => openHabitFile(opts.app, h.file);
  }

  left.createEl('div', { cls: 'habit-streak-line' }).innerHTML = `<span class="streak-val">${streak}</span> 🔥`;
  if (opts.slotLabel) left.createEl('div', { cls: 'habit-slot-label', text: opts.slotLabel });
  if (h.missed > 2)   left.createEl('div', { cls: 'habit-warn', text: `⚠ Missed ${h.missed}d` });
  if (opts.penalty)   left.createEl('div', { cls: 'habit-warn', text: `⏰ No streak bonus` });
  if (opts.windDown)  left.createEl('div', { cls: 'habit-warn', text: `🌙 Wind-down` });

  // Right: sub-habits, side by side (wraps/scrolls, never clips off-screen).
  if (h.todayActive && h.slots.length > 0) {
    const right = wrap.createEl('div', { cls: 'habit-info-right' });
    right.appendChild(buildSubHabitChips(h, liveState, h.slots, doneSlots, onSegPress, { penalty: opts.penalty, app: opts.app }));
  }
  return wrap;
}

/* ═══════════════════════════════════════════════════════════════
   DASHBOARD VIEW
═══════════════════════════════════════════════════════════════ */
class HabitDashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin      = plugin;
    this._refreshTimer = null;
    this._clockTimer   = null;
    this._animating    = false;
    this._pressingMap  = new Map();
  }

  getViewType()    { return VIEW_TYPE_DASHBOARD; }
  getDisplayText() { return 'Habit Dashboard'; }
  getIcon()        { return 'layout-dashboard'; }

  async onOpen() {
    await this._render();
    watchHabits(this.plugin, this.plugin.settings.habitFolder, () => {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = setTimeout(() => { if (!this._animating) this._render(); }, 400);
    });
    // Refresh promptly when today's daily note changes so the water bar (and
    // ×2 bonus) updates without waiting for the 60s clock. metadataCache
    // 'changed' fires once the edited frontmatter has been re-parsed.
    this.plugin.registerEvent(this.app.metadataCache.on('changed', file => {
      if (this.plugin.settings.waterEnabled && file?.path === this.plugin._dailyNotePath()) {
        clearTimeout(this._waterTimer);
        this._waterTimer = setTimeout(() => { if (!this._animating) this._render(); }, 250);
      }
    }));
    this._clockTimer = setInterval(() => { if (!this._animating) this._render(); }, 60_000);
  }

  async onClose() {
    clearTimeout(this._refreshTimer);
    clearTimeout(this._waterTimer);
    clearInterval(this._clockTimer);
  }

  async _render() {
    await this.plugin.metadataReady;
    const s      = this.plugin.settings;
    const habits = await loadHabits(this.app, s.habitFolder, this.plugin.habitBackups);
    const dow    = hrNow().day();
    const root   = this.containerEl.children[1];
    root.empty();
    root.addClass('habit-dashboard-view');

    this._buildStreakBar(root, habits);
    const scroll = root.createEl('div', { cls: 'habit-dashboard-scroll' });

    if (!habits.length) {
      scroll.createEl('p', { text: `⚠️ No habits found in ${s.habitFolder}`,
        attr: { style: 'color:var(--text-muted);padding:20px;text-align:center;' } });
      return;
    }

    const timeless = habits.filter(h => h.timeless  && h.activeDays.includes(dow));
    const timed    = habits.filter(h => !h.timeless  && h.activeDays.includes(dow));

    if (timeless.length) {
      scroll.createEl('div', { cls: 'habit-section-label', text: 'Habits' });
      timeless.forEach(h => this._buildTimelessRow(scroll, h));
    }
    if (timed.length) {
      scroll.createEl('div', { cls: 'habit-section-label', text: 'Timeline' });
      this._buildTimeline(scroll, timed);
    }

    if (isInCooldown(s)) {
      scroll.createEl('div', { cls: 'habit-cooldown-banner',
        text: `🌙 Cooldown (${s.cooldownStart}–${s.cooldownEnd}) — only wind-down sub-habits can be checked in` });
    }
  }

  _buildStreakBar(root, habits) {
    const { streak, fractionDoneOn } = calcOverallData(habits);
    const overall = calcOverallLevel(habits);
    const today   = hrNow();
    const bar     = root.createEl('div', { cls: 'habit-streak-bar' });

    const left = bar.createEl('div', { cls: 'hsb-left' });
    const sw   = left.createEl('div', { cls: 'hsb-streak-wrap' });
    sw.createEl('span', { cls: 'hsb-streak-num',  text: String(streak) });
    sw.createEl('span', { cls: 'hsb-streak-fire', text: '🔥' });

    const preview = left.createEl('div', { cls: 'hsb-day-preview' });
    [-2,-1,0,1].forEach(off => {
      const d    = today.clone().add(off,'days');
      const frac = fractionDoneOn(d.format(DATE_FMT));
      const cell = preview.createEl('div', { cls: 'hsb-day' + (off===0?' hsb-day-today':'') + (off>0?' hsb-day-future':'') });
      cell.createEl('span', { cls: 'hsb-day-letter', text: d.format('ddd')[0] });
      if (frac !== null && off <= 0) {
        cell.style.background = `rgba(var(--hr-accent-rgb),${(0.15+frac*0.75).toFixed(2)})`;
        if (frac > 0) cell.style.color = frac === 1 ? 'var(--hr-on-accent)' : 'var(--hr-text-muted)';
      }
    });

    const right = bar.createEl('div', { cls: 'hsb-right' });
    right.createEl('div', { cls: 'hsb-overall-label', text: `All-time Lv${overall.level}  ${Math.round(overall.xp)} / ${overall.xpNeeded} XP` });
    right.createEl('div', { cls: 'hsb-overall-bg' })
      .createEl('div', { cls: 'hsb-overall-fill', attr: { style: `width:${(overall.xp/overall.xpNeeded*100).toFixed(1)}%` } });

    const monthly = calcOverallMonthlyLevel(habits);
    right.createEl('div', { cls: 'hsb-monthly-label', text: `${today.format('MMMM')} Lv${monthly.level}  ${Math.round(monthly.xp)} / ${monthly.xpNeeded} XP` });
    right.createEl('div', { cls: 'hsb-monthly-bg' })
      .createEl('div', { cls: 'hsb-monthly-fill', attr: { style: `width:${(monthly.xp/monthly.xpNeeded*100).toFixed(1)}%` } });

    // Water bonus progress: shows today's water and the current continuous
    // multiplier (1 + water/scale, capped).
    const water = this.plugin._waterStatus();
    if (this.plugin.settings.waterEnabled) {
      const capMult = this.plugin.settings.waterCapMult || 4;
      const pct = Math.min((water.mult - 1) / (capMult - 1 || 1), 1);
      right.createEl('div', { cls: 'hsb-water-label' + (water.active ? ' hsb-water-on' : ''),
        text: `💧 ${water.value ?? 0}${water.active ? `  ×${water.mult.toFixed(2)} XP` : ''}` });
      right.createEl('div', { cls: 'hsb-water-bg' })
        .createEl('div', { cls: 'hsb-water-fill', attr: { style: `width:${(pct*100).toFixed(1)}%` } });
    }

    // Non-negotiable progress: how many of the selected non-negotiables are
    // done today, out of the total required today.
    const nn = this.plugin._nonNegotiableStatus(habits);
    if (nn.total > 0) {
      const pct = nn.done / nn.total;
      const met = nn.done >= nn.total;
      right.createEl('div', { cls: 'hsb-nn-label' + (met ? ' hsb-nn-on' : ''),
        text: `🎯 Non-negotiables ${nn.done}/${nn.total}` });
      right.createEl('div', { cls: 'hsb-nn-bg' })
        .createEl('div', { cls: 'hsb-nn-fill' + (met ? '' : ' hsb-nn-fill-warn'), attr: { style: `width:${(pct*100).toFixed(1)}%` } });
    }
  }

  // Always-expanded card (no compact/hover toggle). Used unconditionally for
  // active/soon timed slots, and for every entry on iOS (shaded when not due
  // right now) so nothing there relies on hover state.
  _buildStaticCard(container, h, liveState, doneSlots, opts = {}) {
    const { shaded, windDown, slotLabel, displayPenalty } = opts;
    const s = this.plugin.settings;
    const card  = container.createEl('div', { cls: 'habit-card' + (shaded ? ' habit-card-shaded' : '') });
    const inner = card.createEl('div', { cls: 'habit-card-inner' });

    let infoEl;
    const reRenderInfo = () => {
      infoEl?.remove();
      infoEl = buildInfoPanel(h, liveState, doneSlots,
        async (slotIdx, segEl, e, host) => {
          const slot = h.slots[slotIdx];
          const { allowed, penalty } = fullSlotGate(h, slot, slotIdx, doneSlots, s);
          if (!allowed) return;
          const key = slot?.raw ?? `${slot?.type ?? 'any'}${slotIdx}`;
          if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
          const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
          if (willFinish) this._animating = true;
          const chainMult = slot?.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
          await this._press(h, liveState, segEl, e, host, penalty, chainMult);
          reRenderInfo();
          if (willFinish) animateCardDone(card, () => { this._animating = false; card.remove(); });
        },
        { app: this.app, windDown, slotLabel, penalty: displayPenalty });
      inner.appendChild(infoEl);
    };
    reRenderInfo();
    return card;
  }

  _buildTimelessRow(container, h) {
    const s         = this.plugin.settings;
    const liveState = makeLiveState(h);

    if (Platform.isIosApp) {
      this._buildStaticCard(container, h, liveState, new Set(liveState.slotsDoneToday), {
        shaded: h.doneToday,
      });
      return;
    }

    const wrapper   = container.createEl('div', { cls: 'habit-timeless-wrapper' });
    const compactEl = wrapper.createEl('div', { cls: 'habit-timeless-compact-wrap' });
    const expandEl  = wrapper.createEl('div', { cls: 'habit-timeless-expand-wrap' });
    let expanded = false;

    const collapse = () => {
      expanded = false;
      expandEl.classList.remove('visible');
      compactEl.classList.remove('hidden');
      setTimeout(() => expandEl.empty(), 280);
    };
    const expand = () => {
      if (expanded) return;
      expanded = true;
      renderExpanded();
      compactEl.classList.add('hidden');
      requestAnimationFrame(() => expandEl.classList.add('visible'));
    };

    const renderCompact = () => {
      compactEl.empty();
      const doneSlots = new Set(liveState.slotsDoneToday);
      const gate = fullSlotGate(h, h.slots[0] ?? { type: 'any' }, 0, doneSlots, s);
      compactEl.appendChild(buildCompactRow(h, liveState, {
        onLabel: () => openHabitFile(this.app, h.file),
        onPill: gate.allowed ? async (segEl, e, host) => {
          await this._press(h, liveState, segEl, e, host, false);
          renderCompact();
          if (liveState.slotsDoneToday.length >= h.timesPerDay && expanded) collapse();
        } : null,
      }));
    };

    const renderExpanded = () => {
      expandEl.empty();
      const card  = expandEl.createEl('div', { cls: 'habit-card' });
      const inner = card.createEl('div', { cls: 'habit-card-inner' });

      let infoEl;
      const reRenderInfo = () => {
        infoEl?.remove();
        const doneSlots = new Set(liveState.slotsDoneToday);

        infoEl = buildInfoPanel(h, liveState, doneSlots,
          async (slotIdx, segEl, e, host) => {
            const slot = h.slots[slotIdx] ?? { type: 'any' };
            const gate = fullSlotGate(h, slot, slotIdx, doneSlots, s);
            if (!gate.allowed) return;
            const key = slot.raw ?? `${slot.type}${slotIdx}`;
            if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
            const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
            // Set the animating guard BEFORE awaiting the press so the file-write's
            // modify event (which schedules a 400ms refresh) can never land mid-animation.
            if (willFinish) this._animating = true;
            const chainMult = slot.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
            await this._press(h, liveState, segEl, e, host, false, chainMult);
            reRenderInfo(); renderCompact();
            if (willFinish) {
              animateCardDone(card, () => { this._animating = false; collapse(); renderCompact(); });
            }
          },
          { app: this.app });
        inner.appendChild(infoEl);
      };
      reRenderInfo();
    };

    renderCompact();

    if (Platform.isMobileApp) {
      compactEl.addEventListener('click', () => expanded ? collapse() : expand());
    } else {
      let hoverTimer   = null;
      let leaveTimer   = null;
      wrapper.addEventListener('mouseenter', () => {
        clearTimeout(leaveTimer);
        hoverTimer = setTimeout(expand, 100);
      });
      wrapper.addEventListener('mouseleave', e => {
        clearTimeout(hoverTimer);
        if (!expanded) return;
        // Debounce collapse: the grow/shrink transition can fire a spurious
        // mouseleave mid-expand.
        clearTimeout(leaveTimer);
        leaveTimer = setTimeout(() => {
          if (expanded && !wrapper.matches(':hover')) collapse();
        }, 150);
      });
    }
  }

  _buildTimeline(container, timed) {
    const s = this.plugin.settings;
    const items = timed.map(h => {
      const liveState = makeLiveState(h);
      const doneSlots  = new Set(liveState.slotsDoneToday);
      // Only real clock-time slots drive the timeline's state classification;
      // 'any' and 'chain' slots have no time of their own and are handled
      // purely through fullSlotGate/chip rendering instead.
      const timedSlots = h.slots.filter(sl => sl.type === 'point' || sl.type === 'range');
      const windDown   = isWindDown(h, s);

      const activeSlot = timedSlots.find(sl => getSlotState(sl).state === 'active' && !doneSlots.has(sl.raw));
      const soonSlot   = timedSlots.find(sl => getSlotState(sl).state === 'soon'   && !doneSlots.has(sl.raw));
      const nextSlot   = timedSlots.find(sl => !doneSlots.has(sl.raw) && ['active','soon','later'].includes(getSlotState(sl).state));
      const allDone    = doneSlots.size >= h.slots.length;

      const hasLater   = timedSlots.some(sl => !doneSlots.has(sl.raw) && getSlotState(sl).state !== 'active' && getSlotState(sl).state !== 'soon');

      let state;
      if (allDone)                                                      state = 'all-done';
      else if (activeSlot)                                              state = 'active';
      else if (soonSlot)                                                state = 'soon';
      else if (nextSlot && getSlotState(nextSlot).state === 'later')   state = 'later';
      else if (hasLater)                                                state = 'off-window';
      else                                                              state = 'done-partial';

      return { h, liveState, doneSlots, activeSlot, soonSlot, nextSlot, state, windDown };
    });

    const order = { 'all-done':0,'done-partial':1,'active':2,'soon':3,'off-window':4,'later':5 };
    items.sort((a,b) => order[a.state] - order[b.state]);
    items.forEach(item => this._buildTimedEntry(container, item));
  }

  _buildTimedEntry(container, { h, liveState, doneSlots, activeSlot, soonSlot, nextSlot, state, windDown }) {
    const s          = this.plugin.settings;
    const activeOrSoon = state === 'active' || state === 'soon';
    const allDone    = state === 'all-done';
    // 'off-window', 'later', and 'done-partial' all mean "the primary timed
    // slot isn't due right now" — but any remaining any/chain sub-habits (and
    // the timed slot itself, off its window) must still be reachable, so all
    // three route through the same interactive treatment below. Only
    // 'all-done' (nothing left to do) gets the inert summary row.
    const displayPenalty = state === 'off-window' && !isFlexModeActive(s);
    const slotToComplete = activeSlot ?? soonSlot;
    const slotLabel = slotToComplete
      ? (getSlotState(slotToComplete).minsUntilStart <= 0 ? slotToComplete.raw : `next: ${slotToComplete.raw}`)
      : null;

    if (activeOrSoon) {
      this._buildStaticCard(container, h, liveState, doneSlots, { slotLabel, windDown });
    } else if (allDone) {
      container.appendChild(buildCompactRow(h, liveState, {
        dimmed: true, allDone: true, onLabel: () => openHabitFile(this.app, h.file),
      }));
    } else if (Platform.isIosApp) {
      this._buildStaticCard(container, h, liveState, doneSlots, { shaded: true, displayPenalty, windDown });
    } else {
      // Compact row that expands on hover into the full info panel; the
      // pill and every chip are gated per-slot via fullSlotGate, so a
      // chain/any sub-habit stays pressable here even while the habit's
      // one timed slot is off its own window.
      this._buildOffWindowEntry(container, { h, liveState, doneSlots, windDown, displayPenalty, habitAllowed: habitInteractable(h, s).allowed,
        countdown: nextSlot ? formatCountdown(getSlotState(nextSlot).minsUntilStart) : null });
    }
  }

  _buildOffWindowEntry(container, { h, liveState, doneSlots, windDown, displayPenalty, habitAllowed, countdown }) {
    const s = this.plugin.settings;
    const wrapper   = container.createEl('div', { cls: 'habit-timeless-wrapper habit-overdue' });
    const compactEl = wrapper.createEl('div', { cls: 'habit-timeless-compact-wrap' });
    const expandEl  = wrapper.createEl('div', { cls: 'habit-timeless-expand-wrap' });

    const nextUndoneIdx = () => h.slots.findIndex((sl, i) => !doneSlots.has(sl.raw ?? `${sl.type}${i}`));

    const renderCompact = () => {
      compactEl.empty();
      compactEl.appendChild(buildCompactRow(h, liveState, {
        onLabel: () => openHabitFile(this.app, h.file),
        countdown,
        onPill: habitAllowed ? async (segEl, e, host) => {
          const idx  = nextUndoneIdx();
          const slot = h.slots[idx] ?? { type:'any' };
          const key  = slot.raw ?? `${slot.type}${idx}`;
          const { allowed, penalty } = fullSlotGate(h, slot, idx, doneSlots, s);
          if (!allowed) return;
          if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
          const chainMult = slot.type === 'chain' ? 1 + idx * CHAIN_BONUS_PER_LINK : 1;
          await this._press(h, liveState, segEl, e, host, penalty, chainMult);
          renderCompact();
        } : null,
      }));
    };

    const renderExpanded = (collapse) => {
      expandEl.empty();
      const card  = expandEl.createEl('div', { cls: 'habit-card' });
      const inner = card.createEl('div', { cls: 'habit-card-inner' });
      let infoEl;
      const reRenderInfo = () => {
        infoEl?.remove();
        infoEl = buildInfoPanel(h, liveState, doneSlots,
          habitAllowed ? async (slotIdx, segEl, e, host) => {
            const slot = h.slots[slotIdx] ?? { type:'any' };
            const key  = slot.raw ?? `${slot.type}${slotIdx}`;
            const { allowed, penalty } = fullSlotGate(h, slot, slotIdx, doneSlots, s);
            if (!allowed) return;
            if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
            const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
            if (willFinish) this._animating = true;
            const chainMult = slot.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
            await this._press(h, liveState, segEl, e, host, penalty, chainMult);
            reRenderInfo(); renderCompact();
            if (willFinish) animateCardDone(card, () => { this._animating = false; collapse(); renderCompact(); });
          } : null,
          { app: this.app, penalty: displayPenalty, windDown });
        inner.appendChild(infoEl);
      };
      reRenderInfo();
    };

    renderCompact();
    wireHoverExpand(wrapper, compactEl, expandEl, renderExpanded);
  }

  async _press(h, liveState, segEl, e, host, penalty = false, extraMult = 1) {
    if (this._pressingMap.get(h.file.path)) return;
    this._pressingMap.set(h.file.path, true);
    try {
      const { earned } = applyCheckin(h, liveState, penalty, this.plugin._waterMultiplier() * extraMult);
      spawnXPToast(host ?? segEl, `+${Math.round(earned)} XP`, 'var(--hr-accent)', this);
      spawnPulse(e.clientX, e.clientY);

      // Mirror the just-persisted state into the plugin's own data.json —
      // a second, independent copy that a corrupted/reverted habit note
      // can be healed from on its next load (see ensureHabitFormat).
      const persisted = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
      if (persisted) await this.plugin.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState));
      else new Notice('Habit Radar: could not save check-in, will retry next load.');
    } finally {
      this._pressingMap.set(h.file.path, false);
    }
  }
}

/* ═══════════════════════════════════════════════════════════════
   STATS CODEBLOCK  ( ```habit-stats``` )
═══════════════════════════════════════════════════════════════ */
function parseStatsConfig(source) {
  const cfg = { habit: null, days: 30, mode: 'all' };
  for (const line of source.split('\n')) {
    const m = line.match(/^\s*([\w-]+)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    const [, key, val] = m;
    if (key === 'habit') cfg.habit = val;
    else if (key === 'days') cfg.days = Math.max(7, Math.min(180, parseInt(val, 10) || 30));
    else if (key === 'mode') cfg.mode = ['overall','habit','all'].includes(val) ? val : 'all';
  }
  return cfg;
}

// Boustrophedon snake calendar: days wind row by row (odd rows reversed) so
// streaks stay continuous across week wraps; each run shows its length.
function buildSnakeCalendar(h, days) {
  const wrap  = domEl('div', 'hcal');
  const today = hrNow().startOf('day');
  const weeks = Math.ceil(days / 7) + 1;
  const start = today.clone().startOf('isoWeek').subtract(weeks - 1, 'weeks');
  const total = weeks * 7;

  const cells = [];
  for (let i = 0; i < total; i++) {
    const date      = start.clone().add(i, 'days');
    const future    = date.isAfter(today);
    const scheduled = h.activeDays.includes(date.day());
    const done      = scheduled && !future && h.instanceSet.has(date.format(DATE_FMT));
    cells.push({ date, future, scheduled, done, isToday: date.isSame(today, 'day') });
  }

  cells.forEach((c, i) => {
    const row = Math.floor(i / 7), pos = i % 7;
    const col = (row % 2 === 0) ? pos : 6 - pos;
    const next = cells[i + 1];

    let bridge = '';
    if (c.done && next && next.done) {
      bridge = (pos === 6) ? 'down' : (row % 2 === 0 ? 'right' : 'left');
    }

    let cls = 'hcal-cell';
    if (c.future)          cls += ' hcal-future';
    else if (!c.scheduled) cls += ' hcal-off';
    else if (c.done)       cls += ' hcal-done';
    else                   cls += ' hcal-miss';
    if (c.isToday) cls += ' hcal-today';
    if (bridge)    cls += ' hcal-b-' + bridge;
    if (c.done) {
      const prevDone = i > 0 && cells[i - 1].done;
      if (!prevDone)      cls += ' hcal-cap-s';
      if (!next?.done)    cls += ' hcal-cap-e';
    }

    const cell = wrap.createEl('div', { cls, attr: {
      style: `grid-row:${row + 1};grid-column:${col + 1};`,
      title: `${c.date.format('ddd MMM D')}${c.future ? '' : c.done ? ' ✓' : c.scheduled ? ' — missed' : ''}`,
    }});

    if (c.done && (!next || !next.done)) {
      let len = 0, j = i;
      while (j >= 0 && cells[j].done) { len++; j--; }
      if (len >= 2) cell.createEl('span', { cls: 'hcal-len', text: String(len) });
    }
  });
  return wrap;
}

function buildXPLevelRow(label, icon, level, xp, xpNeeded, streak, opts = {}) {
  const row = domEl('div', 'hr-stat-row' + (opts.cls ? ' '+opts.cls : ''));
  const R = 20, CIRC = 2 * Math.PI * R;
  const pct = Math.min(xp / xpNeeded, 1);
  const ring = row.createEl('div', { cls: 'hr-stat-ring' });
  ring.innerHTML = `<svg viewBox="0 0 50 50">
    <circle cx="25" cy="25" r="${R}" fill="none" stroke="var(--hr-track)" stroke-width="4.5"/>
    <circle cx="25" cy="25" r="${R}" fill="none" stroke="var(--hr-accent)" stroke-width="4.5"
      stroke-dasharray="${(CIRC*pct).toFixed(1)} ${CIRC.toFixed(1)}"
      stroke-linecap="round" transform="rotate(-90 25 25)"/></svg>`;
  ring.createEl('div', { cls: 'hr-stat-ring-icon', text: icon });

  const mid = row.createEl('div', { cls: 'hr-stat-mid' });
  mid.createEl('div', { cls: 'hr-stat-label', text: label });
  const xpLine = mid.createEl('div', { cls: 'hr-stat-xpline' });
  xpLine.createEl('span', { cls: 'hr-stat-lvl', text: `Lv ${level}` });
  xpLine.createEl('span', { cls: 'hr-stat-xp',  text: `${Math.round(xp)} / ${xpNeeded} XP` });
  mid.createEl('div', { cls: 'hr-stat-bar-bg' })
    .createEl('div', { cls: 'hr-stat-bar-fill', attr: { style: `width:${(pct*100).toFixed(1)}%` } });

  const streakEl = row.createEl('div', { cls: 'hr-stat-streak' });
  streakEl.createEl('span', { text: String(streak) });
  streakEl.createEl('span', { cls: 'hr-stat-streak-fire', text: '🔥' });

  return row;
}

// Daily completion graph: one bar per day, height = fraction of scheduled
// habits completed that day.
function buildCompletionGraph(habits, days) {
  const wrap  = domEl('div', 'hr-cgraph');
  const today = hrNow().startOf('day');
  for (let i = days - 1; i >= 0; i--) {
    const date = today.clone().subtract(i, 'days');
    const key  = date.format(DATE_FMT);
    let sched = 0, done = 0;
    for (const h of habits) {
      if (!h.activeDays.includes(date.day())) continue;
      sched++;
      if (h.instanceSet.has(key)) done++;
    }
    const frac = sched ? done / sched : 0;
    const col  = wrap.createEl('div', { cls: 'hr-cgraph-col' + (i === 0 ? ' hr-cgraph-today' : '') });
    col.createEl('div', { cls: 'hr-cgraph-fill', attr: { style: `height:${Math.max(frac * 100, 4).toFixed(0)}%;opacity:${(0.35 + frac * 0.65).toFixed(2)}` } });
    col.setAttribute('title', `${date.format('MMM D')}: ${done}/${sched}`);
  }
  return wrap;
}

function renderStatsBlock(root, habits, cfg, app) {
  if (!habits.length) {
    root.createEl('p', { text: '⚠️ No habits found.', attr: { style: 'color:var(--text-muted);' } });
    return;
  }

  const targetHabits = cfg.habit
    ? habits.filter(h => h.label.toLowerCase() === cfg.habit.toLowerCase()
                       || h.file.basename.toLowerCase() === cfg.habit.toLowerCase())
    : habits;

  if (cfg.habit && !targetHabits.length) {
    root.createEl('p', { text: `⚠️ No habit matching "${cfg.habit}" found.`, attr: { style: 'color:var(--text-muted);' } });
    return;
  }

  // Overall section
  if (!cfg.habit && (cfg.mode === 'overall' || cfg.mode === 'all')) {
    const overall = calcOverallLevel(habits);
    const { streak } = calcOverallData(habits);
    root.appendChild(buildXPLevelRow('Overall', '🎯', overall.level, overall.xp, overall.xpNeeded, streak, { cls: 'hr-stat-overall' }));
    root.createEl('div', { cls: 'habit-section-label', text: `Completion — last ${cfg.days} days` });
    root.appendChild(buildCompletionGraph(targetHabits, cfg.days));
  }

  // Per-habit section — each habit shows its details on the left and a
  // snake-streak calendar on the right (side by side, no overlap).
  if (cfg.mode === 'habit' || cfg.mode === 'all' || cfg.habit) {
    const list = root.createEl('div', { cls: 'hr-stat-list' });
    targetHabits
      .slice()
      .sort((a, b) => b.streak - a.streak)
      .forEach(h => {
        const card = list.createEl('div', { cls: 'hr-hk-card' });
        const details = card.createEl('div', { cls: 'hr-hk-details' });
        const row  = buildXPLevelRow(h.label, h.icon, h.level, h.xp, h.xpNeeded, h.streak);
        if (app) {
          row.addClass('hr-stat-clickable');
          row.onclick = () => openHabitFile(app, h.file);
        }
        details.appendChild(row);
        card.createEl('div', { cls: 'hr-hk-cal' }).appendChild(buildSnakeCalendar(h, cfg.days));
      });
  }
}

/* ── Sub-habit editor modals ────────────────────────────────── */
class HabitPickerModal extends FuzzySuggestModal {
  constructor(app, files, onPick) {
    super(app);
    this.files = files;
    this.onPick = onPick;
    this.setPlaceholder('Pick a habit to edit…');
  }
  getItems() { return this.files; }
  getItemText(f) {
    const title = this.app.metadataCache.getFileCache(f)?.frontmatter?.title;
    return title || f.basename;
  }
  onChooseItem(f) { this.onPick(f); }
}

class NoteSuggestModal extends FuzzySuggestModal {
  constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Pick a note…'); }
  getItems() { return this.app.vault.getMarkdownFiles(); }
  getItemText(f) { return f.path; }
  onChooseItem(f) { this.onPick(f); }
}

class CommandSuggestModal extends FuzzySuggestModal {
  constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Pick a command…'); }
  getItems() { return this.app.commands.listCommands(); }
  getItemText(c) { return c.name; }
  onChooseItem(c) { this.onPick(c); }
}

// Displays every habit's sub-habit editor in one modal, each in its own
// collapsible section with its own independent Save (so editing one habit
// never risks another's unsaved state).
class AllHabitsEditorModal extends Modal {
  constructor(app, plugin, files, onSaved) {
    super(app);
    this.plugin = plugin;
    this.files  = files;
    this.onSaved = onSaved;
  }

  onOpen() {
    this.titleEl.setText('Edit sub-habits');
    this.modalEl.addClass('habit-subedit-modal');
    this.modalEl.addClass('habit-subedit-modal-all');
    const { contentEl } = this;
    contentEl.empty();
    this.sectionsEl = contentEl.createEl('div', { cls: 'habit-subedit-sections' });
    this.files.forEach((file, i) => this._buildSection(file, i === 0));
  }

  _buildSection(file, openByDefault) {
    const fm = { ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
    const title = fm.title || file.basename;

    const details = this.sectionsEl.createEl('details', { cls: 'habit-subedit-section' });
    if (openByDefault) details.setAttribute('open', '');
    const summary = details.createEl('summary', { text: `${fm.icon || '❓'} ${title}` });
    const body = details.createEl('div', { cls: 'habit-subedit-section-body' });

    new SubHabitEditor(this.app, this.plugin, file, body, () => this.onSaved?.()).mount();
  }

  onClose() { this.contentEl.empty(); }
}

// The row-editing UI itself, extracted so it can mount either inside its own
// modal (single habit) or inside a collapsible section (all habits).
class SubHabitEditor {
  constructor(app, plugin, file, containerEl, onSaved) {
    this.app = app;
    this.plugin = plugin;
    this.file = file;
    this.containerEl = containerEl;
    this.onSaved = onSaved;
  }

  mount() {
    const fm = { ...(this.app.metadataCache.getFileCache(this.file)?.frontmatter ?? {}) };
    const { slots } = parseSlots(fm);
    this.oldSlots = slots;
    this.oldSlotsDone = Array.isArray(fm.slotsDoneToday) ? fm.slotsDoneToday : [];
    this.oldTimesTodayDate = fm.timesTodayDate ?? null;

    this.rows = slots.map((s, i) => {
      const ai = String(s.action || '').indexOf(':');
      return {
        origin: i,
        name: s.name || '',
        time: s.type === 'point' || s.type === 'range' ? s.raw : s.type,
        actionType:  ai < 0 ? 'none' : String(s.action).slice(0, ai),
        actionValue: ai < 0 ? ''     : String(s.action).slice(ai + 1),
      };
    });

    this.render();
  }

  render() {
    this.containerEl.empty();

    const list = this.containerEl.createEl('div', { cls: 'habit-subedit-list' });
    this.rows.forEach((row, i) => this.renderRow(list, row, i));

    const controls = this.containerEl.createEl('div', { cls: 'habit-subedit-controls' });
    const addBtn = controls.createEl('button', { text: '+ Add sub-habit' });
    addBtn.onclick = () => {
      this.rows.push({ origin: null, name: '', time: 'any' });
      this.render();
    };

    const footer = this.containerEl.createEl('div', { cls: 'habit-subedit-footer' });
    this.saveBtn = footer.createEl('button', { text: 'Save', cls: 'mod-cta' });
    this.saveBtn.onclick = () => this.save();

    this.refreshValidity();
  }

  renderRow(list, row, i) {
    const el = list.createEl('div', { cls: 'habit-subedit-row' });

    // Drag handle → reorder. Only the handle is draggable so the text
    // inputs stay selectable; reordering preserves each row's `origin`.
    const handle = el.createEl('span', { cls: 'habit-subedit-handle', text: '⠿' });
    handle.setAttribute('draggable', 'true');
    handle.ondragstart = e => { this._dragFrom = i; e.dataTransfer.effectAllowed = 'move'; el.addClass('dragging'); };
    handle.ondragend   = () => el.removeClass('dragging');
    el.ondragover = e => { e.preventDefault(); el.addClass('drag-over'); };
    el.ondragleave = () => el.removeClass('drag-over');
    el.ondrop = e => { e.preventDefault(); el.removeClass('drag-over'); this._moveRow(this._dragFrom, i); };

    const top = el.createEl('div', { cls: 'habit-subedit-main' });
    const name = top.createEl('input', { attr: { type: 'text', placeholder: 'name (optional)' } });
    name.value = row.name;
    name.oninput = () => { row.name = name.value; };

    const time = top.createEl('input', { cls: 'habit-subedit-time', attr: { type: 'text', placeholder: 'any / chain / 07:30 / 07:00-08:00' } });
    time.value = row.time;

    const del = top.createEl('button', { cls: 'habit-subedit-del', text: '✕' });
    del.disabled = this.rows.length <= 1; // keep at least one sub-habit
    del.onclick = () => { if (this.rows.length > 1) { this.rows.splice(i, 1); this.render(); } };

    const err = el.createEl('div', { cls: 'habit-subedit-err' });
    time.oninput = () => {
      row.time = time.value;
      const msg = validateSlotTime(time.value);
      err.setText(msg || '');
      time.toggleClass('habit-subedit-invalid', !!msg);
      this.refreshValidity();
    };
    if (row.time.trim().toLowerCase() === 'chain') {
      el.createEl('div', { cls: 'habit-subedit-hint',
        text: '🔗 Locked until every sub-habit above it is done today.' });
    }

    // Click-action: open a URL, an internal note, or run a command.
    const actRow = el.createEl('div', { cls: 'habit-subedit-action' });
    const sel = actRow.createEl('select');
    [['none','No action'],['url','Website'],['note','Note'],['cmd','Command']].forEach(([v, t]) => {
      const o = sel.createEl('option', { text: t }); o.value = v;
    });
    sel.value = row.actionType || 'none';

    const val = actRow.createEl('input', { cls: 'habit-subedit-actval', attr: { type: 'text' } });
    val.value = row.actionValue || '';
    val.oninput = () => { row.actionValue = val.value; };

    const pick = actRow.createEl('button', { text: 'Pick…' });
    pick.onclick = () => {
      if (row.actionType === 'note') {
        new NoteSuggestModal(this.app, f => { row.actionValue = f.basename; val.value = f.basename; }).open();
      } else if (row.actionType === 'cmd') {
        new CommandSuggestModal(this.app, c => { row.actionValue = c.id; val.value = c.id; }).open();
      }
    };

    const syncAction = () => {
      row.actionType = sel.value;
      const none = sel.value === 'none';
      val.disabled = none;
      val.placeholder = sel.value === 'url' ? 'https://…' : sel.value === 'note' ? 'Note name' : sel.value === 'cmd' ? 'command-id' : '';
      pick.style.display = (sel.value === 'note' || sel.value === 'cmd') ? '' : 'none';
    };
    sel.onchange = syncAction;
    syncAction();
  }

  _moveRow(from, to) {
    if (from == null || from === to || from < 0 || to < 0) return;
    const [moved] = this.rows.splice(from, 1);
    this.rows.splice(to, 0, moved);
    this.render();
  }

  refreshValidity() {
    const anyInvalid = this.rows.some(r => validateSlotTime(r.time) !== null);
    if (this.saveBtn) this.saveBtn.disabled = anyInvalid;
  }

  async save() {
    if (this.rows.some(r => validateSlotTime(r.time) !== null)) return;
    const ok = await this.plugin.saveSubHabits(
      this.file, this.rows, this.oldSlots, this.oldSlotsDone, this.oldTimesTodayDate);
    if (ok) { new Notice(`Sub-habits saved: ${this.file.basename}`); this.onSaved?.(); }
  }
}

/* ═══════════════════════════════════════════════════════════════
   PLUGIN
═══════════════════════════════════════════════════════════════ */
class HabitRadarPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    // Guard against reading habit frontmatter before Obsidian's metadataCache
    // has finished indexing — this is what caused data to be wiped on mobile
    // right after an iCloud sync. Every call site that reads habits should
    // `await this.metadataReady` first.
    this.metadataReady = new Promise(resolve => {
      const ref = this.app.metadataCache.on('resolved', () => {
        this.app.metadataCache.offref(ref);
        resolve();
      });
      // Safety net: 'resolved' only fires once per vault session, so if it
      // already fired before this listener was registered (or never fires,
      // e.g. an empty vault), don't block habit loading forever.
      setTimeout(resolve, 8000);
    });

    this.registerView(VIEW_TYPE_DASHBOARD, leaf => new HabitDashboardView(leaf, this));
    this.addRibbonIcon('layout-dashboard', 'Open Habit Dashboard', () => this._openDashboard());
    this.addCommand({ id: 'open-habit-dashboard', name: 'Open Habit Dashboard', callback: () => this._openDashboard() });
    this.addCommand({ id: 'edit-sub-habits', name: 'Edit sub-habits (all habits)', callback: () => this._editSubHabits() });
    this.addSettingTab(new HabitSettingsTab(this.app, this));

    // obsidian://habit-radar?habit=<name>[&sub=<name-or-1-based-index>][&open=1]
    // → check in one sub-habit (first, unless &sub= names another) and
    // optionally reveal the dashboard; no habit param → just open dashboard.
    this._widgetGuard = new Set();
    this.registerObsidianProtocolHandler('habit-radar', async (params) => {
      const wantOpen = params.open === '1' || params.open === 'true' || params.action === 'open';
      if (params.habit) {
        await this.checkinSubHabit(params.habit, params.sub);
        if (wantOpen) await this._openDashboard();
      } else {
        await this._openDashboard();
      }
    });
    this.registerMarkdownCodeBlockProcessor('habit-stats', (source, el, ctx) =>
      this._renderStatsBlock(source, el, ctx));

    this._setupNonNegotiables();
  }

  onunload() { this.app.workspace.detachLeavesOfType(VIEW_TYPE_DASHBOARD); }

  async loadSettings() {
    const raw = (await this.loadData()) ?? {};
    // Old data.json was the settings object directly; detect that flat shape.
    const isLegacyFlat = raw.settings === undefined && raw.backups === undefined;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, isLegacyFlat ? raw : (raw.settings ?? {}));
    this.habitBackups = raw.backups ?? {};
    this.runState = raw.srState ?? raw.runState ?? {};
    this.applyTimezone();
  }
  applyTimezone() {
    const v = parseFloat(this.settings.tzOffset);
    TZ_OFFSET_MIN = Number.isFinite(v) ? Math.round(v * 60) : null;
  }
  async _saveAll() { await this.saveData({ settings: this.settings, backups: this.habitBackups, runState: this.runState }); }
  async saveSettings() { this.applyTimezone(); await this._saveAll(); }

  async saveHabitBackup(path, snapshot) {
    this.habitBackups[path] = { ...snapshot, updatedAt: Date.now() };
    await this._saveAll();
  }

  async _openDashboard() {
    await this.metadataReady;
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)[0];
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE_DASHBOARD, active: true });
    }
    workspace.revealLeaf(leaf);
    const view = leaf.view;
    if (view instanceof HabitDashboardView) await view._render();
  }

  // Re-render every open dashboard (e.g. after a headless widget check-in).
  _refreshDashboards() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)) {
      if (leaf.view instanceof HabitDashboardView && !leaf.view._animating) leaf.view._render();
    }
  }

  // Headless check-in of one sub-habit by name. selector: '' = first,
  // a 1-based number, or a slot name. Bypasses the cooldown lock, but not
  // chain-gating — an external caller can't skip ahead in a chain either.
  async checkinFirstSubHabit(query) { return this.checkinSubHabit(query); }

  async checkinSubHabit(query, selector) {
    await this.metadataReady;
    const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
    if (!habits.length) { new Notice('Habit Radar: no habits found.'); return false; }

    const q = String(query).trim().toLowerCase();
    const h = habits.find(x => x.label.toLowerCase() === q || x.file.basename.toLowerCase() === q)
           || habits.find(x => x.label.toLowerCase().includes(q) || x.file.basename.toLowerCase().includes(q));
    if (!h) { new Notice(`Habit Radar: no habit matching "${query}".`); return false; }

    // Resolve which slot to complete.
    let idx = 0;
    const selRaw = (selector ?? '').toString().trim();
    if (selRaw) {
      const asNum = Number(selRaw);
      if (Number.isFinite(asNum) && asNum >= 1) {
        idx = Math.min(Math.floor(asNum) - 1, h.slots.length - 1);
      } else {
        const found = h.slots.findIndex(sl => (sl.name || '').toLowerCase() === selRaw.toLowerCase()
                                            || (sl.name || '').toLowerCase().includes(selRaw.toLowerCase()));
        if (found >= 0) idx = found;
      }
    }

    const slot = h.slots[idx] ?? h.slots[0] ?? { type: 'any' };

    if (this._widgetGuard.has(h.file.path)) return false;
    this._widgetGuard.add(h.file.path);
    try {
      const key = slot.raw ?? `${slot.type}${idx}`;

      const liveState = makeLiveState(h);
      if (liveState.slotsDoneToday.includes(key) || h.doneToday) {
        new Notice(`${h.icon} ${h.label} — already done today`);
        return false;
      }
      if (slot.type === 'chain' && !isChainUnlocked(h, idx, new Set(liveState.slotsDoneToday))) {
        new Notice(`${h.icon} ${h.label} · ${slot.name || 'this sub-habit'} is locked until earlier sub-habits are done.`);
        return false;
      }
      liveState.slotsDoneToday.push(key);

      const chainMult = slot.type === 'chain' ? 1 + idx * CHAIN_BONUS_PER_LINK : 1;
      const { earned, finished } = applyCheckin(h, liveState, false, this._waterMultiplier() * chainMult);
      const ok = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
      if (!ok) { new Notice('Habit Radar: could not save check-in, will retry next load.'); return false; }
      await this.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState));

      this._refreshDashboards();
      const label = slot.name ? `${h.label} · ${slot.name}` : h.label;
      const progress = finished ? '✓' : `${liveState.slotsDoneToday.length}/${h.timesPerDay}`;
      new Notice(`${h.icon} ${label}  +${Math.round(earned)} XP  ${progress}`);
      return true;
    } finally {
      this._widgetGuard.delete(h.file.path);
    }
  }

  // ── Sub-habit editor ───────────────────────────────────────────
  // Opens one modal listing every habit's sub-habits, each in its own
  // collapsible section (independent Save per habit).
  async _editSubHabits() {
    await this.metadataReady;
    const folder = this.settings.habitFolder;
    const files = this.app.vault.getMarkdownFiles().filter(f => f.path.startsWith(folder));
    if (!files.length) { new Notice('Habit Radar: no habit files found in ' + folder); return; }
    files.sort((a, b) => {
      const ta = this.app.metadataCache.getFileCache(a)?.frontmatter?.title || a.basename;
      const tb = this.app.metadataCache.getFileCache(b)?.frontmatter?.title || b.basename;
      return ta.localeCompare(tb);
    });
    new AllHabitsEditorModal(this.app, this, files, () => this._refreshDashboards()).open();
  }

  // Writes edited sub-habits back to frontmatter, remapping today's ticks by
  // each row's origin index. Only sub-habit keys + slotsDoneToday are touched.
  async saveSubHabits(file, rows, oldSlots, oldSlotsDone, oldTimesTodayDate) {
    const todayKey = hrNow().format(DATE_FMT);
    const stillToday = oldTimesTodayDate === todayKey;

    // Old key for a given original slot index, matching parseSlots/_press.
    const oldKeyFor = i => {
      const s = oldSlots[i];
      return s ? (s.raw ?? `${s.type}${i}`) : null;
    };
    // New key for a row at new index i.
    const newKeyFor = (row, i) => {
      const t = normalizeSlotTime(row.time);
      if (t === 'any' || t === 'chain') return `${t}${i}`;
      return t; // point/range slots key on the raw time string
    };

    const newDone = [];
    if (stillToday) {
      const doneSet = new Set(oldSlotsDone);
      rows.forEach((row, i) => {
        if (row.origin == null) return;            // newly added → starts undone
        const oldKey = oldKeyFor(row.origin);
        if (oldKey != null && doneSet.has(oldKey)) newDone.push(newKeyFor(row, i));
      });
    }

    const encodeAction = r => (r.actionType && r.actionType !== 'none' && r.actionValue)
      ? `${r.actionType}:${r.actionValue}` : '';

    const subHabits   = rows.map(r => r.name);
    const plannedTime = rows.map(r => normalizeSlotTime(r.time));
    const subAction   = rows.map(encodeAction);

    const ok = await safeProcessFrontMatter(this.app, file, fm => {
      fm.subHabits   = subHabits;
      fm.plannedTime = plannedTime;
      fm.subAction   = subAction;
      if (stillToday) { fm.slotsDoneToday = newDone; fm.timesTodayDate = todayKey; }
    });
    if (!ok) { new Notice('Habit Radar: could not save sub-habits, try again.'); return false; }
    return true;
  }

  // ── Water bonus ────────────────────────────────────────────────
  _dailyNotePath() {
    const s = this.settings;
    const name = hrNow().format(s.dailyNoteFormat || 'YYYY-MM-DD') + '.md';
    const folder = (s.dailyNoteFolder || '').replace(/\/+$/, '');
    return folder ? `${folder}/${name}` : name;
  }
  // { active, value, mult } — read today's daily note's water property.
  // mult scales continuously with water/waterScale (e.g. 1000ml = +100%),
  // capped at waterCapMult so a typo can't blow up the multiplier.
  _waterStatus() {
    const s = this.settings;
    if (!s.waterEnabled) return { active: false, value: null, mult: 1 };
    const file = this.app.vault.getAbstractFileByPath(this._dailyNotePath());
    let value = null;
    if (file instanceof TFile) {
      const v = Number(this.app.metadataCache.getFileCache(file)?.frontmatter?.[s.waterProperty]);
      if (Number.isFinite(v)) value = v;
    }
    const scale = s.waterScale > 0 ? s.waterScale : 1000;
    const mult  = value ? Math.min(1 + value / scale, s.waterCapMult || 4) : 1;
    return { active: mult > 1, value, mult };
  }
  _waterMultiplier() { return this._waterStatus().mult; }

  // { done, total } for the selected non-negotiables among the given habits,
  // counting only those scheduled today.
  _nonNegotiableStatus(habits) {
    const nn = Array.isArray(this.settings.nonNegotiables) ? this.settings.nonNegotiables.filter(Boolean) : [];
    if (!nn.length) return { done: 0, total: 0 };
    const byPath = new Map(habits.map(h => [h.file.path, h]));
    let done = 0, total = 0;
    for (const entry of nn) {
      const sep = entry.lastIndexOf('::');
      if (sep < 0) continue;
      const h = byPath.get(entry.slice(0, sep));
      const idx = parseInt(entry.slice(sep + 2), 10);
      if (!h || !h.todayActive) continue;
      const slot = h.slots[idx];
      if (!slot) continue;
      total++;
      if (h.slotsDoneToday.includes(slot.raw ?? `${slot.type}${idx}`)) done++;
    }
    return { done, total };
  }

  // ── Non-negotiables ────────────────────────────────────────────
  // If any selected sub-habit is still incomplete by 1h after cooldown starts
  // (clamped to 23:59 so the check never crosses midnight and loses today's
  // completion state), wipe every habit's monthly XP earned today. Lifetime
  // xp/level is never touched — see applyCheckin. Runs once per day.
  _setupNonNegotiables() {
    this._nnCheckDate = hrNow().format(DATE_FMT);
    const tick = () => this._enforceNonNegotiables().catch(err => console.error('[HabitRadar] non-negotiable check failed:', err));
    this.registerInterval(window.setInterval(tick, 60000));
    window.setTimeout(tick, 10000);
  }

  _nonNegotiableDeadlinePassed() {
    const s = this.settings;
    const [ch, cm] = String(s.cooldownStart).split(':').map(Number);
    if (!Number.isFinite(ch)) return false;
    let deadline = hrNow().startOf('day').add(ch, 'hours').add(cm || 0, 'minutes').add(1, 'hour');
    const endOfDay = hrNow().endOf('day');
    if (deadline.isAfter(endOfDay)) deadline = endOfDay;
    return hrNow().isSameOrAfter(deadline);
  }

  async _enforceNonNegotiables() {
    const s = this.settings;
    const nn = Array.isArray(s.nonNegotiables) ? s.nonNegotiables.filter(Boolean) : [];
    if (!nn.length) return;

    const today = hrNow().format(DATE_FMT);
    if (this.runState.nnPenaltyDate === today) return; // already evaluated today
    if (!this._nonNegotiableDeadlinePassed()) return;

    const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
    const byPath = new Map(habits.map(h => [h.file.path, h]));

    // A non-negotiable is met if its slot's key is in that habit's slotsDoneToday.
    let allMet = true;
    for (const entry of nn) {
      const sep = entry.lastIndexOf('::');
      if (sep < 0) continue;
      const path = entry.slice(0, sep), idx = parseInt(entry.slice(sep + 2), 10);
      const h = byPath.get(path);
      if (!h) continue;                       // habit gone → ignore this entry
      if (!h.todayActive) continue;           // not scheduled today → not required today
      const slot = h.slots[idx];
      if (!slot) continue;
      const key = slot.raw ?? `${slot.type}${idx}`;
      if (!h.slotsDoneToday.includes(key)) { allMet = false; break; }
    }

    this.runState.nnPenaltyDate = today;       // evaluate once, regardless of outcome
    await this._saveAll();
    if (allMet) return;

    // Wipe today's earned XP from the monthly track only.
    let wiped = 0;
    for (const h of habits) {
      if (!h.xpToday) continue;
      const liveState = makeLiveState(h);
      applyMonthlyXP(liveState, -h.xpToday);
      liveState.xpToday = 0;
      const ok = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
      if (ok) { await this.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState)); wiped += h.xpToday; }
    }
    this._refreshDashboards();
    new Notice(`⚠ Non-negotiables missed — today's monthly XP removed (−${Math.round(wiped)}).`);
  }

  // Every sub-habit across all habits, for the non-negotiable picker in
  // settings. Returns [{ key, label }] where key is "habitPath::slotIndex".
  async listAllSubHabits() {
    const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
    const out = [];
    for (const h of habits) {
      h.slots.forEach((slot, i) => {
        const nm = slot.name || slot.raw || `part ${i + 1}`;
        out.push({ key: `${h.file.path}::${i}`, label: `${h.icon} ${h.label} · ${nm}` });
      });
    }
    return out;
  }

  /* ── ```habit-stats``` codeblock ──────────────────────────── */
  // Config is simple "key: value" lines, one per line. Supported keys:
  //   habit: <name or filename>   — show a single habit instead of all
  //   days: <number>              — frequency graph window (default 30)
  //   mode: overall | habit | all — which sections to show (default: all)
  async _renderStatsBlock(source, el, ctx) {
    const cfg  = parseStatsConfig(source);
    const root = el.createEl('div', { cls: 'hr-stats-block' });
    root.createEl('div', { cls: 'hr-stats-loading', text: 'Loading habit stats…' });

    const child = new MarkdownRenderChild(root);
    ctx.addChild(child);

    const render = async () => {
      await this.metadataReady;
      const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
      root.empty();
      renderStatsBlock(root, habits, cfg, this.app);
    };

    let timer = null;
    const evtRef = this.app.vault.on('modify', f => {
      if (f.path.startsWith(this.settings.habitFolder)) {
        clearTimeout(timer);
        timer = setTimeout(render, 400);
      }
    });
    child.register(() => { clearTimeout(timer); this.app.vault.offref(evtRef); });

    await render();
  }
}

module.exports = HabitRadarPlugin;