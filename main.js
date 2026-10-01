'use strict';

const { Plugin, PluginSettingTab, Setting, ItemView, Platform, Notice, MarkdownRenderChild, Modal, FuzzySuggestModal, TFile, moment } = require('obsidian');

// Optional timezone override in minutes; null uses device local time.
let TZ_OFFSET_MIN = null;
function hrNow() { return TZ_OFFSET_MIN == null ? moment() : moment().utcOffset(TZ_OFFSET_MIN); }

/* ── Constants ─────────────────────────────────────────────── */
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
const RANDOM_REWARD_CHANCE = 0.12;
const RANDOM_REWARD_MAX_XP = 3;

// Completion bitmap is used only for history displays.
const BITMAP_WINDOW_DAYS   = 128;
const REBASE_SLACK         = 30;
const BITMAP_BYTES         = Math.ceil((BITMAP_WINDOW_DAYS + REBASE_SLACK) / 8);

// Legacy frontmatter keys removed after migration.
const RETIRED_FM_KEYS = ['timesToday', 'subExternal', 'penaltyStreak'];

const DEFAULT_SETTINGS = {
  habitFolder:   'habits/(00) base',
  cooldownStart: '22:30',
  cooldownEnd:   '05:30',
  // Water bonus multiplier: 1 + water / waterScale, capped at waterCapMult.
  waterEnabled:    false,
  dailyNoteFolder: '',
  dailyNoteFormat: 'YYYY-MM-DD',
  waterProperty:   'water',
  waterScale:      1000,
  waterCapMult:    4,
  waterIncrement:  250,
  // Selected sub-habits whose incomplete state can remove that day's XP.
  nonNegotiables: [],
  // Timezone override in hours (e.g. -5, 9, 5.5). '' = device local.
  tzOffset: '',
  // Planned range during which off-window check-ins retain their streak bonus.
  flexStart: '',
  flexEnd:   '',
};

/* ── Required frontmatter fields auto-added on load ─────────── */
// Missing keys are initialized in the live frontmatter.
const REQUIRED_FM = {
  title:              null,   // filled from file.basename if missing
  icon:               '❓',
  target:             [0,1,2,3,4,5,6],
  level:              1,
  xp:                 0,
  slotsDoneToday:     [],
  // Streak counters are updated incrementally.
  streakCurrent:      0,
  streakBest:         0,
  lastCompletedDate:  null,
  totalCompletions:   0,
};
// Bitmap fields need a date-dependent default and are handled in ensureHabitFormat.

/* ── Time validation ────────────────────────────────────────── */
function isValidTime(str) {
  if (!/^\d{1,2}:\d{2}$/.test(str)) return false;
  const [h, m] = str.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function parseTimezoneOffset(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return NaN;
  const hours = Number(text);
  return Number.isFinite(hours) && hours >= -12 && hours <= 14 ? Math.round(hours * 60) : NaN;
}

// Normalize a sub-habit time to any, chain, a time, or a time range.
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

// Late check-ins earn base XP without the streak bonus.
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

/* ── Streak engine ───────────────────────────────────────────── */

// Find the previous scheduled date.
function previousScheduledDate(dateStr, activeDays, lookback = 14) {
  let cursor = moment(dateStr, DATE_FMT).subtract(1, 'day');
  for (let i = 0; i < lookback; i++) {
    if (activeDays.includes(cursor.day())) return cursor.format(DATE_FMT);
    cursor.subtract(1, 'day');
  }
  return null;
}

// Display a streak only through today or the previous scheduled day.
function currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, todayKey, streakSchedule = activeDays) {
  if (!streakCurrent || !lastCompletedDate) return 0;
  if (lastCompletedDate === todayKey) return streakCurrent;
  return lastCompletedDate === previousScheduledDate(todayKey, streakSchedule) ? streakCurrent : 0;
}

// Update the streak when all of today's slots are complete.
function bumpStreakOnComplete(state, activeDays, todayKey) {
  if (state.lastCompletedDate === todayKey) return; // already counted today
  const prevScheduled = previousScheduledDate(todayKey, state.streakSchedule || activeDays);
  state.streakCurrent      = (state.lastCompletedDate === prevScheduled) ? state.streakCurrent + 1 : 1;
  state.lastCompletedDate  = todayKey;
  state.streakSchedule     = [...activeDays];
  state.streakBest         = Math.max(state.streakBest || 0, state.streakCurrent);
  state.totalCompletions   = (state.totalCompletions || 0) + 1;
}

// Count missed scheduled days, capped to keep old gaps inexpensive.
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

/* ── Completion bitmap (display-only cache) ─────────────────── */
function hexToBytes(hex, minLength = 0) {
  const pairs = Math.floor((hex?.length || 0) / 2);
  const bytes = new Uint8Array(Math.max(minLength, pairs));
  for (let i = 0; i < pairs; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
  return bytes;
}
function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

function createSlotId() {
  return `slot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function slotKey(slot, index) {
  return slot?.id || slot?.raw || `${slot?.type ?? 'any'}${index}`;
}

function bitmapToSet(hex, epoch) {
  const set = new Set();
  if (!hex || !epoch || !moment(epoch, DATE_FMT).isValid()) return set;
  const bytes = hexToBytes(hex);
  const start = moment(epoch, DATE_FMT);
  for (let i = 0; i < bytes.length * 8; i++) {
    if ((bytes[i >> 3] >> (7 - (i % 8))) && 1) set.add(start.clone().add(i, 'days').format(DATE_FMT));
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

function mergeCompletionBitmaps(frontmatter, updates) {
  const dates = bitmapToSet(frontmatter.completionBitmap, frontmatter.bitmapEpoch);
  for (const date of bitmapToSet(updates.completionBitmap, updates.bitmapEpoch)) dates.add(date);
  const epoch = hrNow().subtract(BITMAP_WINDOW_DAYS - 1, 'days').format(DATE_FMT);
  return {
    bitmapEpoch: epoch,
    completionBitmap: setToBitmap(dates, epoch),
  };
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

// Whether a habit has at least one timed slot in the cooldown window.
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

// Whole-habit gate for compact rows; individual timed slots are gated below.
function habitInteractable(h, settings) {
  if (!isInCooldown(settings)) return { allowed: true, penalty: false };
  if (h.timeless)              return { allowed: false, penalty: false };
  const timedSlots = h.slots.filter(sl => sl.type !== 'any');
  const hasCooldownSlot = timedSlots.some(sl => slotOverlapsCooldown(sl, settings));
  return { allowed: hasCooldownSlot, penalty: false };
}

// Check whether today's date is inside the planned Flex Mode range.
function isFlexModeActive(settings) {
  const { flexStart, flexEnd } = settings;
  if (!flexStart || !flexEnd) return false;
  const today = hrNow().format(DATE_FMT);
  return today >= flexStart && today <= flexEnd;
}

// A chain slot unlocks after every preceding slot is complete.
function isChainUnlocked(h, slotIdx, doneSlotsSet) {
  for (let i = 0; i < slotIdx; i++) {
    const prior = h.slots[i];
    if (!prior) continue;
    const key = slotKey(prior, i);
    if (!doneSlotsSet.has(key)) return false;
  }
  return true;
}

// Apply chain and cooldown rules for one slot.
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
  const ids = Array.isArray(fm.slotIds) ? fm.slotIds : [];
  // Tolerate frontmatter arrays with mismatched lengths.
  const act = Array.isArray(fm.subAction)   ? fm.subAction   : [];
  const meta = i => ({ action: typeof act[i] === 'string' ? act[i] : '' });

  if (pt == null || pt === 'any') {
    return { timeless: true, slots: [{ type: 'any', name: sub[0] ?? '', id: ids[0], ...meta(0) }], timesPerDay: 1 };
  }

  const ptArr = Array.isArray(pt) ? pt : [pt];
  const slots = ptArr.map((entry, i) => {
    const s = String(entry), name = sub[i] ?? '', m = meta(i);
    if (s === 'any') return { type: 'any', name, id: ids[i], ...m };
    if (s === 'chain') return { type: 'chain', name, id: ids[i], ...m };
    if (/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(s)) {
      const [startStr, endStr] = s.split('-');
      return { type: 'range', raw: s, startStr, endStr, name, id: ids[i], ...m };
    }
    if (/^\d{1,2}:\d{2}$/.test(s)) return { type: 'point', raw: s, name, id: ids[i], ...m };
    return { type: 'any', name, id: ids[i], ...m };
  });
  // 'any' and 'chain' slots do not define a clock schedule.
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
// Add Obsidian's element helpers to detached DOM nodes.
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

// Expand on hover/tap and collapse when the pointer leaves.
function wireHoverExpand(wrapper, compactEl, expandEl, renderExpanded) {
  let expanded = false;
  let cleanupTimer, stackingTimer;
  const compactHeight = wrapper.offsetHeight || 68;
  const collapse = () => {
    if (!expanded) return;
    expanded = false;
    const entry = wrapper.closest('.habit-dashboard-entry');
    clearTimeout(cleanupTimer);
    clearTimeout(stackingTimer);
    stackingTimer = setTimeout(() => {
      if (!expanded) entry?.classList.remove('is-expanded');
    }, 130);
    expandEl.classList.remove('visible');
    compactEl.classList.remove('hidden');
    wrapper.style.height = `${compactHeight}px`;
    cleanupTimer = setTimeout(() => {
      if (!expanded) expandEl.empty();
    }, 220);
  };
  const expand = () => {
    if (expanded) return;
    expanded = true;
    clearTimeout(cleanupTimer);
    clearTimeout(stackingTimer);
    wrapper.closest('.habit-dashboard-entry')?.classList.add('is-expanded');
    renderExpanded(collapse);
    compactEl.classList.add('hidden');
    requestAnimationFrame(() => {
      if (!expanded) return;
      expandEl.classList.add('visible');
      wrapper.style.height = `${Math.max(compactHeight, expandEl.scrollHeight)}px`;
    });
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
  return { expand, collapse};
}

function normalizeDates(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(
    arr.map(d => moment(d)).filter(m => m.isValid()).map(m => m.format(DATE_FMT))
  )];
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

const _frontmatterQueues = new Map();

// Serialize same-file mutations so overlapping check-ins cannot overwrite
// newer frontmatter, while retaining retries for transient iCloud locks.
async function safeProcessFrontMatter(app, file, mutator, attempts = 3) {
  const previous = _frontmatterQueues.get(file.path) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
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
  });
  _frontmatterQueues.set(file.path, task);
  try { return await task; }
  finally { if (_frontmatterQueues.get(file.path) === task) _frontmatterQueues.delete(file.path); }
}

async function ensureHabitFormat(app, file, fm, basename, backups) {
  // Use live frontmatter to avoid overwriting newer synced data from cache.
  let appliedMissing = null;
  let removedAny     = false;
  const backup = backups?.[file.path] ?? null;

  const ok = await safeProcessFrontMatter(app, file, f => {
    // Migrate the legacy date ledger before removing it.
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
    if (!Array.isArray(f.streakSchedule) && Array.isArray(backup?.streakSchedule)) {
      f.streakSchedule = backup.streakSchedule;
      appliedMissing = { ...appliedMissing, streakSchedule: backup.streakSchedule };
    }

    const slotCount = parseSlots(f).slots.length;
    const oldIds = Array.isArray(f.slotIds) ? f.slotIds : [];
    const usedIds = new Set();
    const ids = Array.from({ length: slotCount }, (_, i) => {
      let id = typeof oldIds[i] === 'string' && oldIds[i] ? oldIds[i] : createSlotId();
      if (usedIds.has(id)) id = createSlotId();
      usedIds.add(id);
      return id;
    });
    if (JSON.stringify(ids) !== JSON.stringify(oldIds)) {
      const oldSlots = parseSlots({ ...f, slotIds: oldIds }).slots;
      const keyMap = new Map();
      oldSlots.forEach((slot, i) => {
        const oldKey = slot.raw ?? `${slot.type}${i}`;
        if (oldKey) keyMap.set(oldKey, ids[i]);
      });
      if (Array.isArray(f.slotsDoneToday)) {
        f.slotsDoneToday = [...new Set(f.slotsDoneToday.map(key => keyMap.get(key) ?? key))];
        appliedMissing = { ...appliedMissing, slotsDoneToday: f.slotsDoneToday };
      }
      f.slotIds = ids;
      appliedMissing = { ...appliedMissing, slotIds: ids };
    }

    for (const key of RETIRED_FM_KEYS) {
      if (key in f) { delete f[key]; removedAny = true; }
    }
    if ('complete_instances' in f) { delete f.complete_instances; removedAny = true; }
  });

  if (ok && appliedMissing) Object.assign(fm, appliedMissing);
  if (ok && removedAny) { delete fm.complete_instances; for (const key of RETIRED_FM_KEYS) delete fm[key]; }
}

async function loadHabitData(app, file, backups, dateKey = hrNow().format(DATE_FMT)) {
  const fm    = { ...(app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
  const today = dateKey;

  await ensureHabitFormat(app, file, fm, file.basename, backups);

  const activeDays = (Array.isArray(fm.target) ? fm.target : [fm.target ?? 0]).map(Number);
  const rawStreakSchedule = Array.isArray(fm.streakSchedule) ? fm.streakSchedule.map(Number) : activeDays;
  const streakSchedule = rawStreakSchedule.filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
  if (!streakSchedule.length) streakSchedule.push(...activeDays);
  const { timeless, slots, timesPerDay } = parseSlots(fm);

  // The bitmap is read-only here; it only feeds history displays.
  const bitmapHex   = fm.completionBitmap || '';
  const bitmapEpoch = fm.bitmapEpoch || null;
  const instanceSet = bitmapToSet(bitmapHex, bitmapEpoch);
  const instances   = [...instanceSet];

  // XP and streak counters are updated incrementally at check-in time.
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

  // Monthly XP resets by period stamp; penalties never affect lifetime XP.
  const monthKey = moment(today, DATE_FMT).format('YYYY-MM');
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

  // Track the XP amount and period that a non-negotiable penalty may reverse.
  let xpToday = Number(fm.xpToday);
  if (!Number.isFinite(xpToday) || xpToday < 0) xpToday = 0;
  const xpTodayDate = fm.xpTodayDate ?? null;
  const xpTodayPeriod = fm.xpTodayPeriod
    ?? (xpTodayDate ? moment(xpTodayDate, DATE_FMT).format('YYYY-MM') : null);

  // Completion requires a recorded streak update, not just a matching slot count.
  const todayActive = activeDays.includes(moment(today).day());
  const doneToday   = todayActive && lastCompletedDate === today;

  return {
    file,
    label:      fm.title ?? file.basename,
    icon:       fm.icon  ?? '❓',
    activeDays, timeless, slots, timesPerDay,
    instanceSet, instances,   // display-only, decoded from the bitmap
    bitmapHex, bitmapEpoch,
    streak: currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, today, streakSchedule),
    streakCurrent, streakBest, lastCompletedDate, totalCompletions,
    streakSchedule,
    missed: countMissedDays(streakSchedule, lastCompletedDate, today),
    level, xp, xpNeeded: xpForLevel(level),
    monthlyLevel, monthlyXp, monthlyXpNeeded: xpForLevel(monthlyLevel), monthKey,
    monthlyPeriod: fm.monthlyPeriod ?? null,
    slotsDoneToday, xpToday, xpTodayDate, xpTodayPeriod,
    todayKey: today, todayActive, doneToday,
  };
}

async function loadHabits(app, folder, backups, dateKey) {
  const files = app.vault.getMarkdownFiles().filter(f => f.path.startsWith(folder));
  return Promise.all(files.map(f => loadHabitData(app, f, backups, dateKey)));
}

async function persistHabit(app, file, updates) {
  return safeProcessFrontMatter(app, file, fm => {
    if (updates.completionBitmap !== undefined) {
      const bitmap = mergeCompletionBitmaps(fm, updates);
      Object.assign(fm, updates, bitmap);
    } else {
      Object.assign(fm, updates);
    }
  });
}

// Shared payload for dashboard and protocol-handler check-ins.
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
    xpTodayDate:       liveState.xpTodayDate,
    xpTodayPeriod:     liveState.xpTodayPeriod,
    streakCurrent:     liveState.streakCurrent,
    streakBest:        liveState.streakBest,
    lastCompletedDate: liveState.lastCompletedDate,
    streakSchedule:    liveState.streakSchedule,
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
    streakSchedule:    liveState.streakSchedule,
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
    xpTodayDate:       h.xpTodayDate,
    xpTodayPeriod:     h.xpTodayPeriod,
    streakCurrent:     h.streakCurrent,
    streakBest:        h.streakBest,
    lastCompletedDate: h.lastCompletedDate,
    streakSchedule:    h.streakSchedule,
    totalCompletions:  h.totalCompletions,
    bitmapHex:         h.bitmapHex,
    bitmapEpoch:       h.bitmapEpoch,
  };
}

// Apply check-in rewards to lifetime and monthly XP.
function applyCheckin(h, liveState, penalty = false, waterMultiplier = 1, chainMultiplier = 1, comboBonus = 0) {
  const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey, liveState.streakSchedule);
  const base = xpPerPress(streak, penalty);
  const chainBonus = base * (chainMultiplier - 1);
  const waterBonus = (base + chainBonus) * (waterMultiplier - 1);
  const randomBonus = Math.random() < RANDOM_REWARD_CHANCE
    ? 1 + Math.floor(Math.random() * RANDOM_REWARD_MAX_XP)
    : 0;
  const earned = base + chainBonus + waterBonus + randomBonus + comboBonus;
  const previousLifetimeLevel = liveState.level;
  const previousMonthlyLevel = liveState.monthlyLevel;
  applyXP(liveState, earned);
  applyMonthlyXP(liveState, earned);
  if (liveState.xpTodayDate !== h.todayKey) liveState.xpToday = 0;
  liveState.xpToday = (liveState.xpToday || 0) + earned;
  liveState.xpTodayDate = h.todayKey;
  liveState.xpTodayPeriod = h.monthKey;

  const finished = liveState.slotsDoneToday.length >= h.timesPerDay;
  if (finished) {
    liveState.set.add(h.todayKey);
    bumpStreakOnComplete(liveState, h.activeDays, h.todayKey);
    const bm = markBitmapDone(liveState.bitmapHex, liveState.bitmapEpoch, h.todayKey);
    liveState.bitmapHex   = bm.completionBitmap;
    liveState.bitmapEpoch = bm.bitmapEpoch;
  }
  const newStreak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey, liveState.streakSchedule);
  const achievement = finished && [7, 30, 365].includes(newStreak) ? newStreak : null;
  return {
    earned, finished, base, streakBonus: base - BASE_XP, waterBonus, chainBonus, randomBonus, comboBonus,
    leveledUp: liveState.level > previousLifetimeLevel || liveState.monthlyLevel > previousMonthlyLevel,
    achievement,
  };
}

function formatXPBreakdown(result) {
  const parts = [`base ${BASE_XP}`];
  if (result.streakBonus > 0) parts.push(`streak +${result.streakBonus.toFixed(1)}`);
  if (result.waterBonus > 0) parts.push(`water +${result.waterBonus.toFixed(1)}`);
  if (result.chainBonus > 0) parts.push(`chain +${result.chainBonus.toFixed(1)}`);
  if (result.comboBonus > 0) parts.push(`daily combo +${result.comboBonus}`);
  if (result.randomBonus > 0) parts.push(`🎲 +${result.randomBonus}`);
  return parts.join(' · ');
}
function openHabitFile(app, file) {
  const tf = app.vault.getAbstractFileByPath(file.path);
  if (!tf) { new Notice(`Habit file not found: ${file.path}`); return; }
  const leaf = app.workspace.getMostRecentLeaf();
  if (!leaf) { new Notice('No editor pane available.'); return; }
  leaf.openFile(tf);
}

/* ── Settings tab ───────────────────────────────────────────── */
/* ── Expanded sub-habit checklist ───────────────────────────── */
function buildSubHabitChips(h, liveState, slots, doneSlots, onSegPress, opts = {}) {
  const wrap    = domEl('div', 'habit-subchips habit-subtasks-list');
  const allDone = doneSlots.size >= slots.length;
  const nonNegotiables = new Set(opts.nonNegotiables || []);

  slots.forEach((slot, i) => {
    const key    = slotKey(slot, i);
    const isDone = doneSlots.has(key);
    const name   = slot.name || slot.raw || `Part ${i+1}`;
    const locked = slot.type === 'chain' && !isDone && !isChainUnlocked(h, i, doneSlots);
    const nonNegotiable = nonNegotiables.has(`${h.file.path}::${slot.id}`)
      || nonNegotiables.has(`${h.file.path}::${i}`);

    const chip   = wrap.createEl('div', { cls: 'habit-subchip habit-subtask-row habit-xp-toast-host'
      + (isDone ? ' subchip-done' : '') + (locked ? ' subchip-locked' : '')
      + (nonNegotiable ? ' subchip-non-negotiable' : '') });
    const nameEl = chip.createEl('span', { cls: 'subchip-name', text: name });
    if (nonNegotiable) {
      const marker = chip.createEl('span', { cls: 'subchip-nn-marker', text: '🎯' });
      marker.setAttribute('title', 'Non-negotiable');
      marker.setAttribute('aria-label', 'Non-negotiable');
    }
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
  const { dimmed, allDone, inactive, countdown, onPill, onLabel, nonNegotiables = [] } = opts;
  const row = domEl('div', 'habit-compact-row' + (dimmed || inactive ? ' habit-row-dimmed' : ''));
  const required = new Set(nonNegotiables);
  const isRequired = h.slots.some((slot, i) =>
    required.has(`${h.file.path}::${slot.id}`) || required.has(`${h.file.path}::${i}`));

  const R    = 14, CIRC = 2 * Math.PI * R;
  const pct  = Math.min(liveState.monthlyXp / xpForLevel(liveState.monthlyLevel), 1);
  const ring = row.createEl('div', { cls: 'habit-ring-wrap habit-ring-sm' });
  ring.innerHTML = `<svg viewBox="0 0 36 36">
    <circle cx="18" cy="18" r="${R}" fill="none" stroke="var(--hr-track)" stroke-width="3.5"/>
    <circle cx="18" cy="18" r="${R}" fill="none" stroke="var(--hr-accent)" stroke-width="3.5"
      stroke-dasharray="${(CIRC*pct).toFixed(1)} ${CIRC.toFixed(1)}"
      stroke-linecap="round" transform="rotate(-90 18 18)"/></svg>`;
  ring.createEl('div', { cls: 'habit-ring-icon', text: h.icon, attr: { style: 'font-size:14px' } });

  const meta = row.createEl('div', { cls: 'habit-card-meta' });
  const title = meta.createEl('div', { cls: 'habit-card-title' });
  const lbl = title.createEl('span', { cls: 'habit-compact-label', text: h.label });
  if (onLabel) lbl.onclick = e => { e.stopPropagation(); onLabel(); };
  if (isRequired) {
    const badge = title.createEl('span', { cls: 'habit-nn-badge', text: '🎯' });
    badge.setAttribute('title', 'Non-negotiable');
    badge.setAttribute('aria-label', 'Non-negotiable');
  }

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
          const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey, liveState.streakSchedule);
          segEl.textContent = streak > 0 ? `+${streak}🔥` : '＋';
        }
      }
      if (!isDone && onPill) segEl.onclick = e => { e.stopPropagation(); onPill(segEl, e, pillWrap); };
    }
  }

  if (countdown) {
    const detail = row.createEl('div', { cls: 'habit-card-details' });
    detail.createEl('span', { cls: 'habit-countdown', text: `◷ ${countdown}` });
  }
  return row;
}

/* ── Info panel ─────────────────────────────────────────────── */
function buildInfoPanel(h, liveState, doneSlots, onSegPress, opts = {}) {
  const wrap   = domEl('div', 'habit-info-panel');
  const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey, liveState.streakSchedule);
  const xpPct  = Math.min(liveState.monthlyXp / xpForLevel(liveState.monthlyLevel), 1);
  const required = new Set(opts.nonNegotiables || []);
  const title = wrap.createEl('div', { cls: 'habit-info-title' });
  title.createEl('strong', { text: h.label });
  if (h.slots.some((slot, i) =>
    required.has(`${h.file.path}::${slot.id}`) || required.has(`${h.file.path}::${i}`))) {
    const badge = title.createEl('span', { cls: 'habit-nn-badge', text: '🎯' });
    badge.setAttribute('title', 'Non-negotiable');
    badge.setAttribute('aria-label', 'Non-negotiable');
  }
  if (opts.onCollapse) {
    const close = title.createEl('button', { cls: 'habit-card-close', text: 'Close' });
    close.setAttribute('type', 'button');
    close.onclick = event => {
      event.stopPropagation();
      opts.onCollapse();
    };
  }

  // Clicking the icon opens the habit file.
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

  if (h.todayActive && h.slots.length > 0) {
    const right = wrap.createEl('div', { cls: 'habit-info-right' });
    right.createEl('div', { cls: 'habit-subtasks-heading', text: 'Subtasks' });
    right.appendChild(buildSubHabitChips(h, liveState, h.slots, doneSlots, onSegPress, {
      penalty: opts.penalty,
      app: opts.app,
      nonNegotiables: opts.nonNegotiables,
    }));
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
    this._animating    = false;
    this._pressingMap  = new Map();
  }
  getViewType() { return VIEW_TYPE_DASHBOARD; }
  getDisplayText() { return 'Habit Dashboard'; }
  getIcon() { return 'layout-dashboard'; }

  async _render() {
    await this.plugin.metadataReady;
    const sequence = (this._renderSequence || 0) + 1;
    this._renderSequence = sequence;
    const s      = this.plugin.settings;
    const habits = await loadHabits(this.app, s.habitFolder, this.plugin.habitBackups);
    if (sequence !== this._renderSequence) return;
    const root   = this.containerEl.children[1];
    root.empty();
    root.addClass('habit-dashboard-view');
    this._buildToolbar(root);
    const scroll = root.createEl('div', { cls: 'habit-dashboard-scroll' });

    if (this._dashboardMode === 'week') {
      this._buildWeeklyView(scroll, habits);
      this._applyDashboardSearch(scroll);
      return;
    }

    const today = hrNow();
    const dow = today.day();
    const scheduled = habits.filter(h => h.activeDays.includes(dow));
    this._buildNonNegotiableSummary(scroll, scheduled);
    if (s.waterEnabled) this._buildWaterCard(scroll);

    if (!habits.length) {
      scroll.createEl('p', { text: `⚠️ No habits found in ${s.habitFolder}`,
        attr: { style: 'color:var(--text-muted);padding:20px;text-align:center;' } });
      return;
    }

    const timeless = scheduled.filter(h => h.timeless);
    const timed    = scheduled.filter(h => !h.timeless);

    if (timeless.length) {
      scroll.createEl('div', { cls: 'habit-section-label', text: '☀' });
      timeless.forEach(h => this._buildSearchableEntry(scroll, h, entry => this._buildTimelessRow(entry, h)));
    }
    if (timed.length) {
      scroll.createEl('div', { cls: 'habit-section-label', text: '◷' });
      this._buildTimeline(scroll, timed);
    }

    this._applyDashboardSearch(scroll);
  }

  _buildToolbar(root) {
    const toolbar = root.createEl('div', { cls: 'hr-dashboard-toolbar' });
    const search = toolbar.createEl('input', {
      cls: 'hr-dashboard-search',
      attr: { type: 'search', placeholder: 'Search habits…', 'aria-label': 'Search habits' },
    });
    search.value = this._searchQuery || '';
    search.oninput = () => {
      this._searchQuery = search.value;
      this._applyDashboardSearch(root);
    };

    const tabs = toolbar.createEl('div', { cls: 'hr-dashboard-tabs' });
    [['today', '☀'], ['week', '▦']].forEach(([mode, label]) => {
      const button = tabs.createEl('button', {
        cls: 'hr-dashboard-tab' + ((this._dashboardMode || 'today') === mode ? ' is-active' : ''),
        text: label,
      });
      button.setAttribute('type', 'button');
    button.setAttribute('title', mode === 'today' ? 'Today' : 'This week');
    button.setAttribute('aria-label', mode === 'today' ? 'Today' : 'This week');
      button.onclick = () => {
        this._dashboardMode = mode;
        this._render();
      };
    });
  }

  _buildSearchableEntry(container, habit, render) {
    const entry = container.createEl('div', { cls: 'dashboard-searchable habit-dashboard-entry' });
    const searchText = [habit.label, ...habit.slots.map(slot => slot.name)].filter(Boolean).join(' ').toLowerCase();
    entry.setAttribute('data-search', searchText);
    render(entry);
  }

  _applyDashboardSearch(root) {
    const query = String(this._searchQuery || '').trim().toLowerCase();
    root.querySelectorAll('.dashboard-searchable').forEach(entry => {
      entry.style.display = !query || (entry.getAttribute('data-search') || '').includes(query) ? '' : 'none';
    });
  }

  _buildNonNegotiableSummary(container, habits) {
    const status = this.plugin._nonNegotiableStatus(habits);
    const summary = container.createEl('section', { cls: 'hr-nn-summary' });
    const heading = summary.createEl('div', { cls: 'hr-widget-heading' });
    heading.createEl('strong', { text: '🎯' });
    heading.setAttribute('title', 'Non-negotiables');
    heading.setAttribute('aria-label', 'Non-negotiables');
    heading.createEl('span', { text: `${status.done}/${status.total} ✓` });
    if (status.done < status.total) {
      const month = hrNow().format('YYYY-MM');
      const atRisk = habits
        .filter(h => h.xpTodayDate === h.todayKey
          && (h.xpTodayPeriod ?? h.monthKey) === month
          && h.monthKey === month)
        .reduce((total, habit) => total + (Number.isFinite(habit.xpToday) ? habit.xpToday : 0), 0);
      if (atRisk > 0) {
        summary.createEl('span', {
          cls: 'hr-nn-risk',
          text: `−${atRisk.toFixed(1)} XP at risk`,
          attr: { title: 'Monthly XP at risk if required habits are not completed' },
        });
      }
    }
    const boxes = summary.createEl('div', { cls: 'hr-nn-boxes', attr: { role: 'img',
      'aria-label': `${status.done} of ${status.total} selected non-negotiables complete` } });
    const selected = Math.min(status.total, 3);
    const completed = Math.min(status.done, selected);
    for (let i = 0; i < 3; i++) {
      boxes.createEl('span', {
        cls: 'hr-nn-box' + (i >= selected ? ' is-unused' : i < completed ? ' is-done' : ''),
        attr: { 'aria-hidden': 'true' },
      });
    }
  }

  _buildWaterCard(container) {
    const settings = this.plugin.settings;
    const water = this.plugin._waterStatus();
    const target = Math.max(Number(settings.waterScale) || 1000, 1);
    const progress = Math.min((water.value || 0) / target, 1);
    const tracker = container.createEl('section', { cls: 'hr-water-card' });
    tracker.createEl('span', { cls: 'hr-water-icon', text: '💧' });
    const heading = tracker.createEl('div', { cls: 'hr-widget-heading' });
    heading.setAttribute('aria-label', 'Water tracker');
    heading.createEl('strong', { text: `${water.value ?? 0}/${target} ml` });
    heading.createEl('span', { text: `×${water.mult.toFixed(2)}` });
    const content = tracker.createEl('div', { cls: 'hr-water-content' });
    content.createEl('div', { cls: 'hr-widget-progress' })
      .createEl('div', { attr: { style: `width:${(progress * 100).toFixed(1)}%` } });
    if (water.invalid) content.createEl('span', { cls: 'hr-water-multiplier', text: '⚠' });
    const add = tracker.createEl('button', {
      cls: 'hr-water-add',
      text: `+${settings.waterIncrement || 250}`,
    });
    add.setAttribute('type', 'button');
    add.setAttribute('aria-label', `Add ${settings.waterIncrement || 250} ml water`);
    add.onclick = () => this.plugin._addWater();
  }

  _buildWeeklyView(container, habits) {
    const start = hrNow().startOf('isoWeek');
    const end = start.clone().add(6, 'days');
    const week = container.createEl('section', { cls: 'hr-week-view' });
    week.createEl('div', { cls: 'habit-section-label', text: `▦ ${start.format('MMM D')}–${end.format('MMM D')}` });
    const today = hrNow();
    const dates = Array.from({ length: 7 }, (_, offset) => start.clone().add(offset, 'days'));
    const scroll = week.createEl('div', { cls: 'hr-week-scroll' });
    const grid = scroll.createEl('div', { cls: 'hr-week-heatmap' });
    const header = grid.createEl('div', { cls: 'hr-week-heatmap-header' });
    header.createEl('span', { cls: 'hr-week-heatmap-habit-heading', text: 'Habit' });
    dates.forEach(date => {
      const day = header.createEl('div', {
        cls: 'hr-week-heatmap-day' + (date.isSame(today, 'day') ? ' is-today' : ''),
        attr: { 'aria-label': date.format('dddd, MMM D') },
      });
      day.createEl('span', { text: date.format('dd') });
      day.createEl('strong', { text: date.format('D') });
    });
    if (!habits.length) {
      scroll.createEl('p', { text: `⚠️ No habits found in ${this.plugin.settings.habitFolder}`,
        attr: { style: 'color:var(--text-muted);padding:20px;text-align:center;' } });
      return;
    }
    habits
      .slice()
      .sort((a, b) => a.label.localeCompare(b.label))
      .forEach(habit => {
        const row = grid.createEl('article', { cls: 'hr-week-heatmap-row dashboard-searchable' });
        row.setAttribute('data-search', [habit.label, ...habit.slots.map(slot => slot.name)].join(' ').toLowerCase());
        const title = row.createEl('div', { cls: 'hr-week-heatmap-title' });
        const habitLink = title.createEl('a', {
          cls: 'hr-week-heatmap-link',
          text: `${habit.icon} ${habit.label}`,
          attr: { href: '#', title: `Open ${habit.label}`, 'aria-label': `Open ${habit.label}` },
        });
        habitLink.onclick = event => {
          event.preventDefault();
          openHabitFile(this.app, habit.file);
        };
        dates.forEach((date, dayIndex) => {
          const active = habit.activeDays.includes(date.day());
          const complete = active && habit.instanceSet.has(date.format(DATE_FMT));
          const future = date.isAfter(today, 'day');
          const status = !active ? 'rest day' : complete ? 'complete' : future ? 'upcoming' : 'missed';
          row.createEl('span', {
            cls: 'hr-week-heatmap-cell' + (complete ? ' is-complete' : '')
              + (active && !complete && !future ? ' is-missed' : '')
              + (!active ? ' is-rest' : '') + (future && active && !complete ? ' is-future is-upcoming' : '')
              + (date.isSame(today, 'day') ? ' is-today' : ''),
            attr: {
              style: `--heatmap-delay:${dayIndex * 24}ms`,
              title: `${date.format('ddd, MMM D')} · ${status}`,
              'aria-label': `${habit.label}, ${date.format('dddd, MMM D')}: ${status}`,
              role: 'img',
            },
          });
        });
      });
    const legend = week.createEl('div', { cls: 'hr-week-heatmap-legend' });
    legend.createEl('span', { cls: 'is-complete', text: 'Complete' });
    legend.createEl('span', { cls: 'is-missed', text: 'Missed' });
    legend.createEl('span', { cls: 'is-rest', text: 'Rest day' });
    legend.createEl('span', { cls: 'is-upcoming', text: 'Upcoming' });
  }

  // Static card used for due slots and on iOS, where hover is unavailable.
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
          if (this._pressingMap.get(h.file.path)) return;
          const slot = h.slots[slotIdx];
          const { allowed, penalty } = fullSlotGate(h, slot, slotIdx, doneSlots, s);
          if (!allowed) return;
          const key = slotKey(slot, slotIdx);
          if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
          const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
          if (willFinish) this._animating = true;
          const chainMult = slot?.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
          await this._press(h, liveState, segEl, e, host, penalty, chainMult);
          reRenderInfo();
          if (willFinish) animateCardDone(card, () => {
            this._animating = false;
            card.remove();
            this.plugin._refreshDashboards();
          });
        },
        { app: this.app, windDown, slotLabel, penalty: displayPenalty, nonNegotiables: s.nonNegotiables });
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

    const renderCompact = () => {
      compactEl.empty();
      const doneSlots = new Set(liveState.slotsDoneToday);
      const slotIdx = h.slots.findIndex((slot, index) => !doneSlots.has(slotKey(slot, index)));
      const slot = h.slots[slotIdx] ?? { type: 'any' };
      const gate = slotIdx >= 0 ? fullSlotGate(h, slot, slotIdx, doneSlots, s) : { allowed: false, penalty: false };
      compactEl.appendChild(buildCompactRow(h, liveState, {
        nonNegotiables: s.nonNegotiables,
        onLabel: () => openHabitFile(this.app, h.file),
        onPill: gate.allowed ? async (segEl, e, host) => {
          if (this._pressingMap.get(h.file.path)) return;
          const key = slotKey(slot, slotIdx);
          if (!doneSlots.has(key)) liveState.slotsDoneToday.push(key);
          const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
          if (willFinish && expanded) this._animating = true;
          const chainMult = slot.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
          await this._press(h, liveState, segEl, e, host, gate.penalty, chainMult);
          renderCompact();
          if (willFinish && expanded) {
            animateCardDone(expandEl.querySelector('.habit-card'), () => {
              this._animating = false;
              collapse();
              renderCompact();
              this.plugin._refreshDashboards();
            });
          }
        } : null,
      }));
    };

    const renderExpanded = (collapse = () => {}) => {
      expandEl.empty();
      const card  = expandEl.createEl('div', { cls: 'habit-card' });
      const inner = card.createEl('div', { cls: 'habit-card-inner' });

      let infoEl;
      const reRenderInfo = () => {
        infoEl?.remove();
        const doneSlots = new Set(liveState.slotsDoneToday);

        infoEl = buildInfoPanel(h, liveState, doneSlots,
          async (slotIdx, segEl, e, host) => {
            if (this._pressingMap.get(h.file.path)) return;
            const slot = h.slots[slotIdx] ?? { type: 'any' };
            const gate = fullSlotGate(h, slot, slotIdx, doneSlots, s);
            if (!gate.allowed) return;
            const key = slotKey(slot, slotIdx);
            if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
            const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
            // Prevent the file-change refresh from interrupting the done animation.
            if (willFinish) this._animating = true;
            const chainMult = slot.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
            await this._press(h, liveState, segEl, e, host, false, chainMult);
            reRenderInfo(); renderCompact();
            if (willFinish) {
              animateCardDone(card, () => {
                this._animating = false;
                collapse();
                renderCompact();
                this.plugin._refreshDashboards();
              });
            }
          },
          { app: this.app, nonNegotiables: s.nonNegotiables, onCollapse: collapse });
        inner.appendChild(infoEl);
      };
      reRenderInfo();
    };

    renderCompact();
    wireHoverExpand(wrapper, compactEl, expandEl, collapse =>
      renderExpanded(collapse));
  }

  _buildTimeline(container, timed) {
    const s = this.plugin.settings;
    const items = timed.map(h => {
      const liveState = makeLiveState(h);
      const doneSlots  = new Set(liveState.slotsDoneToday);
      // Untimed 'any' and 'chain' slots are handled by the slot gate.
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
    items.forEach(item => this._buildSearchableEntry(container, item.h,
      entry => this._buildTimedEntry(entry, item)));
  }

  _buildTimedEntry(container, { h, liveState, doneSlots, activeSlot, soonSlot, nextSlot, state, windDown }) {
    const s          = this.plugin.settings;
    const activeOrSoon = state === 'active' || state === 'soon';
    const allDone    = state === 'all-done';
    // Keep unfinished slots reachable even when their scheduled time has passed.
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
        nonNegotiables: s.nonNegotiables,
      }));
    } else if (Platform.isIosApp) {
      this._buildStaticCard(container, h, liveState, doneSlots, { shaded: true, displayPenalty, windDown });
    } else {
      // Expandable row; each slot is checked independently by fullSlotGate.
      this._buildOffWindowEntry(container, { h, liveState, doneSlots, windDown, displayPenalty, habitAllowed: habitInteractable(h, s).allowed,
        countdown: nextSlot ? formatCountdown(getSlotState(nextSlot).minsUntilStart) : null });
    }
  }

  _buildOffWindowEntry(container, { h, liveState, doneSlots, windDown, displayPenalty, habitAllowed, countdown }) {
    const s = this.plugin.settings;
    const wrapper   = container.createEl('div', { cls: 'habit-timeless-wrapper habit-overdue' });
    const compactEl = wrapper.createEl('div', { cls: 'habit-timeless-compact-wrap' });
    const expandEl  = wrapper.createEl('div', { cls: 'habit-timeless-expand-wrap' });

    const nextUndoneIdx = () => h.slots.findIndex((sl, i) => !doneSlots.has(slotKey(sl, i)));

    const renderCompact = () => {
      compactEl.empty();
      compactEl.appendChild(buildCompactRow(h, liveState, {
        nonNegotiables: s.nonNegotiables,
        onLabel: () => openHabitFile(this.app, h.file),
        countdown,
        onPill: habitAllowed ? async (segEl, e, host) => {
          if (this._pressingMap.get(h.file.path)) return;
          const idx  = nextUndoneIdx();
          const slot = h.slots[idx] ?? { type:'any' };
          const key  = slotKey(slot, idx);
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
            if (this._pressingMap.get(h.file.path)) return;
            const slot = h.slots[slotIdx] ?? { type:'any' };
            const key  = slotKey(slot, slotIdx);
            const { allowed, penalty } = fullSlotGate(h, slot, slotIdx, doneSlots, s);
            if (!allowed) return;
            if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
            const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
            if (willFinish) this._animating = true;
            const chainMult = slot.type === 'chain' ? 1 + slotIdx * CHAIN_BONUS_PER_LINK : 1;
            await this._press(h, liveState, segEl, e, host, penalty, chainMult);
            reRenderInfo(); renderCompact();
            if (willFinish) animateCardDone(card, () => {
              this._animating = false;
              collapse();
              renderCompact();
              this.plugin._refreshDashboards();
            });
          } : null,
          { app: this.app, penalty: displayPenalty, windDown, nonNegotiables: s.nonNegotiables, onCollapse: collapse });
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
      const isFinishing = liveState.slotsDoneToday.length >= h.timesPerDay;
      const comboBonus = this.plugin._dailyComboBonus(h.file.path, h.todayKey, isFinishing);
      const reward = applyCheckin(h, liveState, penalty, this.plugin._waterMultiplier(), extraMult, comboBonus);
      const { earned } = reward;
      spawnXPToast(host ?? segEl, `+${earned.toFixed(1)} XP`, 'var(--hr-accent)', this);
      spawnPulse(e.clientX, e.clientY);

      // Keep a backup snapshot for recovery if the habit note is reverted.
      const persisted = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
      if (persisted) {
        if (reward.finished) await this.plugin._recordDailyCompletion(h.file.path, h.todayKey);
        await this.plugin.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState));
        this.plugin._refreshDashboards();
      } else {
        if (reward.finished) this.plugin._releaseDailyCompletion(h.file.path, h.todayKey);
        new Notice('Habit Radar: could not save check-in, will retry next load.');
      }
      if (persisted) {
        const detail = formatXPBreakdown(reward);
        const notices = [`+${earned.toFixed(1)} XP (${detail})`];
        if (reward.leveledUp) notices.push(`Level up! Monthly Lv${liveState.monthlyLevel} · lifetime Lv${liveState.level}`);
        if (reward.achievement) notices.push(`🏅 ${reward.achievement}-day streak milestone!`);
        new Notice(notices.join('\n'), 5000);
      }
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

// Snake calendar reverses every other week so streaks bridge week boundaries.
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

// One completion ratio bar per day.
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

  // Overall stats.
  if (!cfg.habit && (cfg.mode === 'overall' || cfg.mode === 'all')) {
    const overall = calcOverallLevel(habits);
    const { streak } = calcOverallData(habits);
    root.appendChild(buildXPLevelRow('Overall', '🎯', overall.level, overall.xp, overall.xpNeeded, streak, { cls: 'hr-stat-overall' }));
    root.createEl('div', { cls: 'habit-section-label', text: `Completion — last ${cfg.days} days` });
    root.appendChild(buildCompletionGraph(targetHabits, cfg.days));
  }

  // Per-habit details and calendar.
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
class NoteSuggestModal extends FuzzySuggestModal {
  constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Pick a note…'); }
}

class CommandSuggestModal extends FuzzySuggestModal {
  constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Pick a command…'); }
}

// Edit each habit in its own collapsible section with an independent Save.
class AllHabitsEditorModal extends Modal {
  constructor(app, plugin, files, onSaved) {
    super(app);
    this.plugin = plugin;
    this.files  = files;
    this.onSaved = onSaved;
  }
  onOpen() {
    this.modalEl.addClass('habit-subedit-modal-all');
    this.contentEl.createEl('h2', { text: 'Edit sub-habits' });
    this.sectionsEl = this.contentEl.createEl('div', { cls: 'habit-subedit-sections' });
    this.files.forEach(file => this._buildSection(file, true));
  }
  onClose() {
    this.contentEl.empty();
  }
  _buildSection(file, openByDefault) {
    const fm = { ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
    const title = fm.title || file.basename;

    const details = this.sectionsEl.createEl('details', { cls: 'habit-subedit-section' });
    if (openByDefault) details.setAttribute('open', '');
    details.createEl('summary', { text: `${fm.icon || '❓'} ${title}` });
    const body = details.createEl('div', { cls: 'habit-subedit-section-body' });

    new SubHabitEditor(this.app, this.plugin, file, body, () => this.onSaved?.()).mount();
  }
}

// Reusable sub-habit row editor.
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
        id: s.id || createSlotId(),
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
      this.rows.push({
        origin: null,
        id: createSlotId(),
        name: '',
        time: 'any',
        actionType: 'none',
        actionValue: '',
      });
      this.render();
    };

    const footer = this.containerEl.createEl('div', { cls: 'habit-subedit-footer' });
    this.saveBtn = footer.createEl('button', { text: 'Save', cls: 'mod-cta' });
    this.saveBtn.onclick = () => this.save();

    this.refreshValidity();
  }

  renderRow(list, row, i) {
    const el = list.createEl('div', { cls: 'habit-subedit-row' });

    // Drag only the handle to keep text inputs selectable.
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
      val.disabled = sel.value === 'none';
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
    this.metadataReady = new Promise(resolve => this.app.workspace.onLayoutReady(resolve));
    await this.loadSettings();

    this.registerView(VIEW_TYPE_DASHBOARD, leaf => new HabitDashboardView(leaf, this));
    this.app.workspace.onLayoutReady(() => this._refreshDashboards());
    this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
      if (leaf?.view instanceof HabitDashboardView) leaf.view._render();
    }));
    const isHabitPath = path => {
      const folder = this.settings.habitFolder.replace(/\/+$/, '');
      return path === folder || path.startsWith(`${folder}/`);
    };
    const refreshChangedHabit = file => {
      if (file?.path && isHabitPath(file.path)) this._refreshDashboards();
    };
    this.registerEvent(this.app.vault.on('modify', refreshChangedHabit));
    this.registerEvent(this.app.vault.on('create', refreshChangedHabit));
    this.registerEvent(this.app.vault.on('delete', refreshChangedHabit));
    this.registerEvent(this.app.metadataCache.on('changed', file => refreshChangedHabit(file)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (isHabitPath(file.path) || isHabitPath(oldPath)) this._refreshDashboards();
    }));
    this.registerInterval(window.setInterval(() => this._refreshDashboards(), 60000));
    this.settingsTab = new HabitRadarSettingTab(this.app, this);
    this.addSettingTab(this.settingsTab);
    this.addRibbonIcon('layout-dashboard', 'Open Habit Dashboard', () => this._openDashboard());
    this.addCommand({
      id: 'open-habit-dashboard',
      name: 'Open Habit Dashboard',
      callback: () => this._openDashboard(),
    });
    this.addCommand({
      id: 'edit-sub-habits-all',
      name: 'Edit sub-habits (all habits)',
      callback: () => this._editSubHabits(),
    });
    this.addCommand({
      id: 'add-water',
      name: 'Add water',
      callback: () => this._addWater(),
    });
    this.registerObsidianProtocolHandler('habit-radar', async params => {
      if (!params.habit) {
        new Notice('Habit Radar: protocol URL requires a habit parameter.');
        return;
      }
      await this.checkinSubHabit(params.habit, params.sub);
      if (params.open === '1') await this._openDashboard();
    });
    this.registerMarkdownCodeBlockProcessor('habit-stats', (source, el, ctx) =>
      this._renderStatsBlock(source, el, ctx));

    this._setupNonNegotiables();
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_DASHBOARD);
  }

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
    const offset = parseTimezoneOffset(this.settings.tzOffset);
    TZ_OFFSET_MIN = Number.isFinite(offset) ? offset : null;
    if (Number.isNaN(offset)) console.warn('[HabitRadar] Invalid timezone offset; using device local time.');
  }
  async _saveAll() {
    const previous = this._dataWriteQueue ?? Promise.resolve();
    this._dataWriteQueue = previous.catch(() => {}).then(() =>
      this.saveData({ settings: this.settings, backups: this.habitBackups, runState: this.runState }));
    await this._dataWriteQueue;
  }
  async saveSettings() { this.applyTimezone(); await this._saveAll(); }

  async saveHabitBackup(path, snapshot) {
    this.habitBackups[path] = { ...snapshot, updatedAt: Date.now() };
    await this._saveAll();
  }

  _releaseDailyCompletion(path, date) {
    if (this.runState.dailyComboDate !== date || !Array.isArray(this.runState.dailyComboPaths)) return;
    this.runState.dailyComboPaths = this.runState.dailyComboPaths.filter(item => item !== path);
  }

  _dailyComboBonus(path, date, completing) {
    if (!completing) return 0;
    if (this.runState.dailyComboDate !== date || !Array.isArray(this.runState.dailyComboPaths)) {
      this.runState.dailyComboDate = date;
      this.runState.dailyComboPaths = [];
    }
    const paths = this.runState.dailyComboPaths;
    if (paths.includes(path)) return 0;
    const count = paths.length + 1;
    const bonus = count === 3 ? 2 : count === 5 ? 5 : 0;
    paths.push(path);
    return bonus;
  }

  async _recordDailyCompletion(path, date) {
    if (this.runState.dailyComboDate !== date || !Array.isArray(this.runState.dailyComboPaths)) {
      this.runState.dailyComboDate = date;
      this.runState.dailyComboPaths = [];
    }
    if (!this.runState.dailyComboPaths.includes(path)) this.runState.dailyComboPaths.push(path);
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

  // Protocol-handler check-in by habit and optional slot selector.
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
      const key = slotKey(slot, idx);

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
      const isFinishing = liveState.slotsDoneToday.length >= h.timesPerDay;
      const comboBonus = this._dailyComboBonus(h.file.path, h.todayKey, isFinishing);
      const reward = applyCheckin(h, liveState, false, this._waterMultiplier(), chainMult, comboBonus);
      const { earned, finished } = reward;
      const ok = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
      if (!ok) {
        if (finished) this._releaseDailyCompletion(h.file.path, h.todayKey);
        new Notice('Habit Radar: could not save check-in, will retry next load.');
        return false;
      }
      if (finished) await this._recordDailyCompletion(h.file.path, h.todayKey);
      await this.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState));

      this._refreshDashboards();
      const label = slot.name ? `${h.label} · ${slot.name}` : h.label;
      const progress = finished ? '✓' : `${liveState.slotsDoneToday.length}/${h.timesPerDay}`;
      const milestone = reward.achievement ? ` · 🏅 ${reward.achievement}-day streak` : '';
      const levelUp = reward.leveledUp ? ` · Level up: Lv${liveState.monthlyLevel}` : '';
      new Notice(`${h.icon} ${label}  +${earned.toFixed(1)} XP (${formatXPBreakdown(reward)})  ${progress}${milestone}${levelUp}`);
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
    const folderPrefix = `${folder.replace(/\/+$/, '')}/`;
    const files = this.app.vault.getMarkdownFiles().filter(f => f.path.startsWith(folderPrefix));
    if (!files.length) { new Notice('Habit Radar: no habit files found in ' + folder); return; }
    files.sort((a, b) => {
      const ta = this.app.metadataCache.getFileCache(a)?.frontmatter?.title || a.basename;
      const tb = this.app.metadataCache.getFileCache(b)?.frontmatter?.title || b.basename;
      return ta.localeCompare(tb);
    });
    new AllHabitsEditorModal(this.app, this, files, () => {
      this._refreshDashboards();
      this.settingsTab?.refreshSubHabitTimeline();
    }).open();
  }

  // Writes edited sub-habits back to frontmatter, remapping today's ticks by
  // each row's stable ID so reordering cannot detach progress from a slot.
  async saveSubHabits(file, rows, oldSlots, oldSlotsDone, oldTimesTodayDate) {
    const todayKey = hrNow().format(DATE_FMT);
    const stillToday = oldTimesTodayDate === todayKey;

    // Old key for a given original slot index, matching parseSlots/_press.
    const oldKeyFor = i => {
      const s = oldSlots[i];
      return s ? slotKey(s, i) : null;
    };

    const doneSet = new Set(oldSlotsDone);
    const newDone = stillToday
      ? rows.filter(row => row.origin != null && doneSet.has(oldKeyFor(row.origin))).map(row => row.id)
      : [];

    const encodeAction = r => (r.actionType && r.actionType !== 'none' && r.actionValue)
      ? `${r.actionType}:${r.actionValue}` : '';

    const subHabits   = rows.map(r => r.name);
    const plannedTime = rows.map(r => normalizeSlotTime(r.time));
    const subAction   = rows.map(encodeAction);
    const slotIds     = rows.map(r => r.id || createSlotId());

    const ok = await safeProcessFrontMatter(this.app, file, fm => {
      fm.subHabits   = subHabits;
      fm.plannedTime = plannedTime;
      fm.subAction   = subAction;
      fm.slotIds     = slotIds;
      if (stillToday) { fm.slotsDoneToday = newDone; fm.timesTodayDate = todayKey; }
    });
    if (!ok) { new Notice('Habit Radar: could not save sub-habits, try again.'); return false; }
    const prefix = `${file.path}::`;
    const selected = (this.settings.nonNegotiables || []).filter(Boolean);
    const migrated = [];
    for (const entry of selected) {
      if (!entry.startsWith(prefix)) { migrated.push(entry); continue; }
      const ref = entry.slice(prefix.length);
      const oldIndex = /^\d+$/.test(ref) ? Number(ref) : oldSlots.findIndex(slot => slot.id === ref);
      const row = rows.find(candidate => candidate.origin === oldIndex);
      if (row) migrated.push(`${prefix}${row.id}`);
    }
    if (migrated.length !== selected.length || migrated.some((entry, i) => entry !== selected[i])) {
      this.settings.nonNegotiables = [...new Set(migrated)];
      await this.saveSettings();
    }
    return true;
  }

  // ── Water bonus ────────────────────────────────────────────────
  _dailyNotePath() {
    const s = this.settings;
    const name = hrNow().format(s.dailyNoteFormat || 'YYYY-MM-DD') + '.md';
    const folder = (s.dailyNoteFolder || '').replace(/\/+$/, '');
    return folder ? `${folder}/${name}` : name;
  }
  async _addWater() {
    const property = String(this.settings.waterProperty || '').trim();
    const increment = Number(this.settings.waterIncrement);
    if (!/^[A-Za-z_][\w-]*$/.test(property)) {
      new Notice('Habit Radar: water property must be a simple YAML key.');
      return;
    }
    if (!Number.isFinite(increment) || increment <= 0) {
      new Notice('Habit Radar: water increment must be a positive number.');
      return;
    }

    const path = this._dailyNotePath();
    let file = this.app.vault.getAbstractFileByPath(path);
    if (!file) {
      const folder = path.split('/').slice(0, -1).join('/');
      if (folder) {
        let partial = '';
        for (const segment of folder.split('/')) {
          partial = partial ? `${partial}/${segment}` : segment;
          if (!this.app.vault.getAbstractFileByPath(partial)) {
            try { await this.app.vault.createFolder(partial); }
            catch (err) {
              if (!this.app.vault.getAbstractFileByPath(partial)) {
                console.error(`[HabitRadar] unable to create daily note folder ${partial}:`, err);
                new Notice(`Habit Radar: could not create folder ${partial}.`);
                return;
              }
            }
          }
        }
      }
      try {
        file = await this.app.vault.create(path, `---\n${property}: ${increment}\n---\n`);
      } catch (err) {
        console.error(`[HabitRadar] unable to create daily note ${path}:`, err);
        new Notice(`Habit Radar: could not create daily note ${path}.`);
        return;
      }
    }
    if (!(file instanceof TFile)) {
      new Notice(`Habit Radar: daily note path is not a file: ${path}`);
      return;
    }

    let invalidValue = false;
    let total = 0;
    const ok = await safeProcessFrontMatter(this.app, file, fm => {
      const raw = fm[property];
      const current = raw == null ? 0 : Number(raw);
      if (!Number.isFinite(current) || current < 0) { invalidValue = true; return; }
      total = current + increment;
      fm[property] = total;
    });
    if (!ok) {
      new Notice('Habit Radar: could not update water in today’s note.');
      return;
    }
    if (invalidValue) {
      new Notice(`Habit Radar: "${property}" in today’s note is not a valid non-negative number.`);
      return;
    }
    this._waterOverride = { path, value: total };
    this._refreshDashboards();
    new Notice(`💧 Water: ${total} ml today (+${increment} ml)`);
  }
  // { active, value, mult } — read today's daily note's water property.
  // mult scales continuously with water/waterScale (e.g. 1000ml = +100%),
  // capped at waterCapMult so a typo can't blow up the multiplier.
  _waterStatus() {
    const s = this.settings;
    if (!s.waterEnabled) return { active: false, value: null, mult: 1, invalid: false };
    const file = this.app.vault.getAbstractFileByPath(this._dailyNotePath());
    let value = null;
    let invalid = false;
    if (this._waterOverride?.path === this._dailyNotePath()) {
      value = this._waterOverride.value;
    } else if (file instanceof TFile) {
      const raw = this.app.metadataCache.getFileCache(file)?.frontmatter?.[s.waterProperty];
      if (raw != null && raw !== '') {
        const v = Number(raw);
        if (Number.isFinite(v) && v >= 0) value = v;
        else {
          invalid = true;
          const warningKey = `${file.path}:${String(raw)}`;
          this._invalidWaterWarnings ??= new Set();
          if (!this._invalidWaterWarnings.has(warningKey)) {
            this._invalidWaterWarnings.add(warningKey);
            new Notice(`Habit Radar: "${s.waterProperty}" in ${file.basename} is not a valid non-negative number.`);
          }
        }
      }
    }
    const scale = s.waterScale > 0 ? s.waterScale : 1000;
    const mult  = value ? Math.min(1 + value / scale, s.waterCapMult || 4) : 1;
    return { active: mult > 1, value, mult, invalid };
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
      if (!h || !h.todayActive) continue;
      const ref = entry.slice(sep + 2);
      const idx = /^\d+$/.test(ref) ? Number(ref) : h.slots.findIndex(slot => slot.id === ref);
      if (idx < 0) continue;
      const slot = h.slots[idx];
      if (!slot) continue;
      total++;
      if (h.slotsDoneToday.includes(slotKey(slot, idx))) done++;
    }
    return { done, total };
  }

  // ── Non-negotiables ────────────────────────────────────────────
  // If any selected sub-habit is still incomplete by 1h after cooldown starts,
  // wipe that date's monthly XP. The deadline may cross midnight; lifetime XP
  // is never touched.
  _setupNonNegotiables() {
    const tick = () => this._enforceNonNegotiables().catch(err => console.error('[HabitRadar] non-negotiable check failed:', err));
    this.registerInterval(window.setInterval(tick, 60000));
    window.setTimeout(tick, 10000);
  }

  _nonNegotiablePenaltyDate() {
    const s = this.settings;
    if (!isValidTime(s.cooldownStart)) return null;
    const [ch, cm] = String(s.cooldownStart).split(':').map(Number);
    if (!Number.isFinite(ch) || !Number.isFinite(cm)) return null;
    const now = hrNow();
    const todayStart = now.clone().startOf('day');
    const deadlineFor = start => start.clone().add(ch, 'hours').add(cm, 'minutes').add(1, 'hour');
    const today = now.format(DATE_FMT);
    if (now.isSameOrAfter(deadlineFor(todayStart))) return today;
    const yesterday = now.clone().subtract(1, 'day').format(DATE_FMT);
    return now.isSameOrAfter(deadlineFor(todayStart.clone().subtract(1, 'day'))) ? yesterday : null;
  }

  async _enforceNonNegotiables() {
    const s = this.settings;
    const nn = Array.isArray(s.nonNegotiables) ? s.nonNegotiables.filter(Boolean) : [];
    if (!nn.length) return;

    const penaltyDate = this._nonNegotiablePenaltyDate();
    if (!penaltyDate || this.runState.nnPenaltyDate === penaltyDate) return;

    const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups, penaltyDate);
    const byPath = new Map(habits.map(h => [h.file.path, h]));

    // A non-negotiable is met if its slot's key is in that habit's slotsDoneToday.
    let allMet = true;
    for (const entry of nn) {
      const sep = entry.lastIndexOf('::');
      if (sep < 0) continue;
      const path = entry.slice(0, sep), ref = entry.slice(sep + 2);
      const h = byPath.get(path);
      if (!h) continue;                       // habit gone → ignore this entry
      if (!h.todayActive) continue;           // not scheduled today → not required today
      const idx = /^\d+$/.test(ref) ? Number(ref) : h.slots.findIndex(slot => slot.id === ref);
      if (idx < 0) continue;
      const slot = h.slots[idx];
      if (!slot) continue;
      const key = slotKey(slot, idx);
      if (!h.slotsDoneToday.includes(key)) { allMet = false; break; }
    }

    if (allMet) {
      this.runState.nnPenaltyDate = penaltyDate;
      await this._saveAll();
      return;
    }

    // Reverse only the XP earned on this date and only from its month ledger.
    let wiped = 0;
    let failed = false;
    for (const h of habits) {
      let changed = false;
      let snapshot = null;
      const targetPeriod = moment(penaltyDate, DATE_FMT).format('YYYY-MM');
      const ok = await safeProcessFrontMatter(this.app, h.file, fm => {
        if (fm.xpTodayDate !== penaltyDate) return;
        const amount = Number(fm.xpToday);
        const xpPeriod = fm.xpTodayPeriod
          ?? moment(penaltyDate, DATE_FMT).format('YYYY-MM');
        if (Number.isFinite(amount) && amount > 0
          && fm.monthlyPeriod === targetPeriod && xpPeriod === targetPeriod) {
          const stat = {
            xp: Number.isFinite(Number(fm.monthlyXp)) ? Number(fm.monthlyXp) : 0,
            level: Number.isFinite(Number(fm.monthlyLevel)) && Number(fm.monthlyLevel) >= 1
              ? Number(fm.monthlyLevel) : 1,
          };
          applyXP(stat, -amount);
          fm.monthlyXp = stat.xp;
          fm.monthlyLevel = stat.level;
          wiped += amount;
        }
        fm.xpToday = 0;
        fm.xpTodayDate = null;
        fm.xpTodayPeriod = null;
        changed = true;
        snapshot = {
          ...(this.habitBackups[h.file.path] ?? {}),
          icon: h.icon,
          monthlyXp: fm.monthlyXp,
          monthlyLevel: fm.monthlyLevel,
          monthlyPeriod: fm.monthlyPeriod,
        };
      });
      if (!ok) {
        failed = true;
        new Notice(`Habit Radar: could not apply XP penalty to ${h.label}.`);
      } else if (changed) {
        await this.saveHabitBackup(h.file.path, snapshot);
      }
    }
    if (!failed) {
      this.runState.nnPenaltyDate = penaltyDate;
      await this._saveAll();
    }
    this._refreshDashboards();
    new Notice(`⚠ Non-negotiables missed — ${Math.round(wiped)} monthly XP removed from ${moment(penaltyDate).format('MMM D')}.`);
  }

  // Return schedule details for the settings timeline and stable keys for non-negotiables.
  async listAllSubHabits() {
    const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
    const out = [];
    for (const h of habits) {
      h.slots.forEach((slot, i) => {
        const name = slot.name || `part ${i + 1}`;
        const isTimed = slot.type === 'point' || slot.type === 'range';
        const time = slot.type === 'point' || slot.type === 'range' ? slot.raw : slot.type;
        const clockMinutes = value => {
          if (!value || !/^\d{1,2}:\d{2}$/.test(value)) return null;
          const [hours, minutes] = value.split(':').map(Number);
          return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
        };
        const startMinute = slot.type === 'range'
          ? clockMinutes(slot.startStr)
          : slot.type === 'point' ? clockMinutes(slot.raw) : null;
        const endMinute = slot.type === 'range'
          ? clockMinutes(slot.endStr)
          : startMinute == null ? null : Math.min(startMinute + 45, 24 * 60);
        const invalidTime = isTimed
          && (startMinute == null || endMinute == null || endMinute <= startMinute);
        out.push({
          key: `${h.file.path}::${slot.id}`,
          label: `${h.icon} ${h.label} · ${name}`,
          file: h.file,
          habit: h.label,
          icon: h.icon,
          name,
          time,
          isTimed,
          invalidTime,
          days: [...new Set(h.activeDays.filter(day => Number.isInteger(day) && day >= 0 && day <= 6))],
          startMinute,
          endMinute,
        });
      });
    }
    return out;
  }

  /* ── ```habit-stats``` codeblock ──────────────────────────── */
  // Supported config keys: habit, days, and mode (overall, habit, or all).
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

class HabitRadarSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Habit Radar Settings' });

    new Setting(containerEl)
      .setName('Habit folder')
      .setDesc('Folder containing your habit Markdown files.')
      .addText(text => text
        .setPlaceholder('habits')
        .setValue(this.plugin.settings.habitFolder)
        .onChange(async value => {
          this.plugin.settings.habitFolder = value.trim().replace(/^\/+|\/+$/g, '');
          await this.plugin.saveSettings();
          this.refreshSubHabitTimeline();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Cooldown start')
      .setDesc('Start of the cooldown period, in 24-hour HH:MM format.')
      .addText(text => text
        .setPlaceholder('22:30')
        .setValue(this.plugin.settings.cooldownStart)
        .onChange(async value => {
          if (!isValidTime(value)) {
            new Notice('Habit Radar: enter a valid cooldown start time (HH:MM).');
            return;
          }
          this.plugin.settings.cooldownStart = value;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Cooldown end')
      .setDesc('End of the cooldown period, in 24-hour HH:MM format.')
      .addText(text => text
        .setPlaceholder('05:30')
        .setValue(this.plugin.settings.cooldownEnd)
        .onChange(async value => {
          if (!isValidTime(value)) {
            new Notice('Habit Radar: enter a valid cooldown end time (HH:MM).');
            return;
          }
          this.plugin.settings.cooldownEnd = value;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Timezone offset')
      .setDesc('UTC offset in hours (for example, -5 or 5.5). Leave blank to use device time.')
      .addText(text => text
        .setPlaceholder('Use device time')
        .setValue(this.plugin.settings.tzOffset)
        .onChange(async value => {
          const offset = parseTimezoneOffset(value);
          if (Number.isNaN(offset)) {
            new Notice('Habit Radar: timezone offset must be between -12 and 14 hours.');
            return;
          }
          this.plugin.settings.tzOffset = value.trim();
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Enable water bonus')
      .setDesc('Use water logged in the daily note to increase XP.')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.waterEnabled)
        .onChange(async value => {
          this.plugin.settings.waterEnabled = value;
          await this.plugin.saveSettings();
          this.display();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Daily note folder')
      .setDesc('Folder for daily notes; leave blank if notes are in the vault root.')
      .addText(text => text
        .setPlaceholder('Daily')
        .setValue(this.plugin.settings.dailyNoteFolder)
        .onChange(async value => {
          this.plugin.settings.dailyNoteFolder = value.trim().replace(/^\/+|\/+$/g, '');
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Daily note date format')
      .setDesc('Moment.js date format used to find the daily note.')
      .addText(text => text
        .setPlaceholder('YYYY-MM-DD')
        .setValue(this.plugin.settings.dailyNoteFormat)
        .onChange(async value => {
          this.plugin.settings.dailyNoteFormat = value.trim() || DEFAULT_SETTINGS.dailyNoteFormat;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));

    new Setting(containerEl)
      .setName('Water property')
      .setDesc('Frontmatter property containing the amount of water in millilitres.')
      .addText(text => text
        .setPlaceholder('water')
        .setValue(this.plugin.settings.waterProperty)
        .onChange(async value => {
          this.plugin.settings.waterProperty = value.trim() || DEFAULT_SETTINGS.waterProperty;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));

    this.addNumberSetting(containerEl, 'Water per command (ml)', 'Amount added by the Add water command and dashboard button.', 'waterIncrement', 1);
    this.addNumberSetting(containerEl, 'Water scale (ml)', 'Water amount that provides a 1× XP multiplier increase.', 'waterScale', 1);
    this.addNumberSetting(containerEl, 'Maximum water multiplier', 'Maximum XP multiplier from water.', 'waterCapMult', 1);

    new Setting(containerEl)
      .setName('Flex Mode start')
      .setDesc('First date of the planned Flex Mode period (YYYY-MM-DD).')
      .addText(text => {
        text.inputEl.type = 'date';
        text.setValue(this.plugin.settings.flexStart);
        text.onChange(async value => {
          this.plugin.settings.flexStart = value;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        });
      });

    new Setting(containerEl)
      .setName('Flex Mode end')
      .setDesc('Last date of the planned Flex Mode period (YYYY-MM-DD).')
      .addText(text => {
        text.inputEl.type = 'date';
        text.setValue(this.plugin.settings.flexEnd);
        text.onChange(async value => {
          this.plugin.settings.flexEnd = value;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        });
      });

    new Setting(containerEl)
      .setName('Sub-habit timeline')
      .setDesc('Weekly schedule from each habit’s planned days and sub-habit times. Select a habit name to open its note.');
    const timelineActions = containerEl.createEl('div', { cls: 'hr-subhabit-timeline-actions' });
    const editSubHabits = timelineActions.createEl('button', { text: 'Edit sub-habits…' });
    editSubHabits.setAttribute('type', 'button');
    editSubHabits.onclick = () => this.plugin._editSubHabits();
    const timelineContainer = containerEl.createEl('div', { cls: 'hr-subhabit-timeline-container' });
    this.timelineContainer = timelineContainer;
    this.renderSubHabitTimeline(timelineContainer).catch(error => {
      console.error('[HabitRadar] unable to load sub-habit timeline:', error);
      timelineContainer.empty();
      timelineContainer.createEl('p', { text: 'Could not load the sub-habit schedule. Check the console for details.' });
      new Notice('Habit Radar: could not load sub-habit timeline.');
    });

    new Setting(containerEl)
      .setName('Non-negotiable sub-habits')
      .setDesc('If any selected sub-habit is incomplete after cooldown, that day’s monthly XP is removed.');
    const nonNegotiableList = containerEl.createEl('div', { cls: 'habit-nn-list' });
    this.renderNonNegotiables(nonNegotiableList).catch(err => {
      console.error('[HabitRadar] unable to load non-negotiable settings:', err);
      new Notice('Habit Radar: could not load non-negotiable sub-habits.');
    });
  }

  async renderNonNegotiables(containerEl) {
    const subHabits = await this.plugin.listAllSubHabits();
    containerEl.empty();
    if (!subHabits.length) {
      containerEl.createEl('p', { text: 'No sub-habits found in the selected habit folder.' });
      return;
    }

    const selected = new Set(this.plugin.settings.nonNegotiables || []);
    for (const subHabit of subHabits) {
      const label = containerEl.createEl('label', { cls: 'habit-nn-item' });
      const checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
      checkbox.checked = selected.has(subHabit.key);
      label.createEl('span', { text: subHabit.label });
      checkbox.onchange = async () => {
        if (checkbox.checked) selected.add(subHabit.key);
        else selected.delete(subHabit.key);
        this.plugin.settings.nonNegotiables = [...selected];
        await this.plugin.saveSettings();
        this.plugin._refreshDashboards();
      };
    }
  }

  async renderSubHabitTimeline(containerEl) {
    const sequence = (this._timelineSequence || 0) + 1;
    this._timelineSequence = sequence;
    containerEl.empty();
    containerEl.createEl('p', { cls: 'hr-subhabit-loading', text: 'Loading weekly schedule…' });
    const subHabits = await this.plugin.listAllSubHabits();
    if (sequence !== this._timelineSequence) return;
    containerEl.empty();
    if (!subHabits.length) {
      containerEl.createEl('p', { text: 'No sub-habits found in the selected habit folder.' });
      return;
    }

    const weekdays = [
      { day: 1, label: 'Mon' }, { day: 2, label: 'Tue' }, { day: 3, label: 'Wed' },
      { day: 4, label: 'Thu' }, { day: 5, label: 'Fri' }, { day: 6, label: 'Sat' },
      { day: 0, label: 'Sun' },
    ];
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const schedule = containerEl.createEl('div', { cls: 'hr-subhabit-timeline' });
    const scroller = schedule.createEl('div', { cls: 'hr-subhabit-timeline-scroll' });
    const grid = scroller.createEl('div', { cls: 'hr-subhabit-timeline-grid' });
    const header = grid.createEl('div', { cls: 'hr-subhabit-timeline-header' });
    header.createEl('div', { cls: 'hr-subhabit-time-heading', text: 'Time' });
    weekdays.forEach(({ day, label }) => {
      header.createEl('div', {
        cls: 'hr-subhabit-day-heading',
        text: label,
        attr: { 'aria-label': dayNames[day], title: dayNames[day] },
      });
    });

    const appendHabitLink = (parent, subHabit) => {
      const link = parent.createEl('a', {
        cls: 'hr-subhabit-event-link',
        text: `${subHabit.icon} ${subHabit.habit} · ${subHabit.name}`,
        attr: { href: '#', title: `${subHabit.habit} · ${subHabit.name}` },
      });
      link.onclick = event => {
        event.preventDefault();
        openHabitFile(this.app, subHabit.file);
      };
    };
    const allDay = grid.createEl('div', { cls: 'hr-subhabit-anytime-row' });
    allDay.createEl('div', { cls: 'hr-subhabit-time-heading', text: 'Any time' });
    weekdays.forEach(({ day }) => {
      const cell = allDay.createEl('div', { cls: 'hr-subhabit-anytime-cell' });
      subHabits
        .filter(item => item.days.includes(day) && !item.isTimed)
        .forEach(item => {
          const event = cell.createEl('div', { cls: 'hr-subhabit-event is-anytime' });
          event.createEl('span', { cls: 'hr-subhabit-event-time', text: item.time === 'chain' ? 'Chain' : 'Any time' });
          appendHabitLink(event, item);
        });
    });

    const timeline = grid.createEl('div', { cls: 'hr-subhabit-timeline-body' });
    const hourHeight = 48;
    const timeAxis = timeline.createEl('div', { cls: 'hr-subhabit-time-axis' });
    for (let hour = 0; hour < 24; hour++) {
      timeAxis.createEl('span', { text: `${String(hour).padStart(2, '0')}:00` });
    }
    weekdays.forEach(({ day }) => {
      const lane = timeline.createEl('div', { cls: 'hr-subhabit-day-lane' });
      lane.setAttribute('aria-label', dayNames[day]);
      const items = subHabits
        .filter(item => item.days.includes(day) && item.isTimed && !item.invalidTime)
        .sort((a, b) => a.startMinute - b.startMinute || a.name.localeCompare(b.name));
      const laneEnds = [];
      const positioned = items.map(item => {
        let column = laneEnds.findIndex(end => end <= item.startMinute);
        if (column < 0) column = laneEnds.length;
        laneEnds[column] = item.endMinute ?? item.startMinute + 45;
        return { item, column };
      });
      const columnCount = Math.max(laneEnds.length, 1);
      positioned.forEach(({ item, column }) => {
        const duration = Math.max((item.endMinute ?? item.startMinute + 45) - item.startMinute, 0);
        const top = item.startMinute / 60 * hourHeight;
        const height = Math.max(24, Math.min(duration * hourHeight / 60, 24 * hourHeight - top));
        const event = lane.createEl('div', {
          cls: 'hr-subhabit-event',
          attr: {
            style: `top:${top}px;height:${height}px;left:calc(${column * 100 / columnCount}% + 2px);width:calc(${100 / columnCount}% - 4px)`,
            title: `${item.name} · ${item.habit} · ${item.time}`,
          },
        });
        event.createEl('span', { cls: 'hr-subhabit-event-time', text: item.time });
        appendHabitLink(event, item);
      });
    });

    const noDays = subHabits.filter(item => !item.days.length && !item.invalidTime);
    if (noDays.length) {
      const unscheduled = schedule.createEl('div', { cls: 'hr-subhabit-unscheduled' });
      unscheduled.createEl('strong', { text: 'No scheduled days' });
      noDays.forEach(item => {
        const entry = unscheduled.createEl('div', { cls: 'hr-subhabit-unscheduled-entry' });
        entry.createEl('span', { cls: 'hr-subhabit-event-time', text: item.time === 'chain' ? 'Chain' : item.time || 'Any time' });
        appendHabitLink(entry, item);
      });
    }
    const invalidTimes = subHabits.filter(item => item.invalidTime);
    if (invalidTimes.length) {
      const invalid = schedule.createEl('div', { cls: 'hr-subhabit-unscheduled is-invalid' });
      invalid.createEl('strong', { text: 'Invalid time' });
      invalidTimes.forEach(item => {
        const entry = invalid.createEl('div', { cls: 'hr-subhabit-unscheduled-entry' });
        entry.createEl('span', { cls: 'hr-subhabit-event-time', text: item.time });
        appendHabitLink(entry, item);
        entry.createEl('span', { text: weekdays.filter(day => item.days.includes(day.day)).map(day => day.label).join(', ') || 'No days' });
      });
    }
  }

  refreshSubHabitTimeline() {
    if (!this.timelineContainer) return;
    this.renderSubHabitTimeline(this.timelineContainer).catch(error => {
      console.error('[HabitRadar] unable to refresh sub-habit timeline:', error);
      new Notice('Habit Radar: could not refresh sub-habit timeline.');
    });
  }

  addNumberSetting(containerEl, name, description, key, minimum) {
    new Setting(containerEl)
      .setName(name)
      .setDesc(description)
      .addText(text => text
        .setValue(String(this.plugin.settings[key]))
        .onChange(async value => {
          const number = Number(value);
          if (!Number.isFinite(number) || number < minimum) {
            new Notice(`Habit Radar: ${name} must be at least ${minimum}.`);
            return;
          }
          this.plugin.settings[key] = number;
          await this.plugin.saveSettings();
          this.plugin._refreshDashboards();
        }));
  }
}

module.exports = HabitRadarPlugin;