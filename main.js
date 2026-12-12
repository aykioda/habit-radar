'use strict';

const { Plugin, PluginSettingTab, Setting, ItemView, Platform, Notice, Modal, FuzzySuggestModal, TFile, moment } = require('obsidian');

function hrNow() { return moment(); }

/* ── Constants ─────────────────────────────────────────────── */
const VIEW_TYPE_DASHBOARD  = 'habit-dashboard-view';
const VIEW_TYPE_PROGRESS   = 'habit-progress-view';
const DATE_FMT             = 'YYYY-MM-DD';
const SLOT_BUFFER_MINS     = 5;   // grace window around a slot's edges
const SLOT_EXPAND_MINS     = 10;  // how early a card expands before a slot starts
const MAX_GLOBAL_TOASTS    = 8;
const MISSED_DAYS_CAP      = 90;
const WEEK_DAYS            = [0, 1, 2, 3, 4, 5, 6];
const WEEK_DAY_LABELS      = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const BASE_XP               = 1;
const STREAK_BONUS_PER_DAY  = 0.03;
const STREAK_BONUS_CAP_DAYS = 100;
const CHAIN_BONUS_PER_LINK  = 0.05; // +5% XP per prior sub-habit a chain link required
const RANDOM_REWARD_CHANCE = 0.12;
const RANDOM_REWARD_MAX_XP = 3;
const NON_NEG_STREAK_LOOKBACK_DAYS = 2600;

// Completion bitmap is used only for history displays.
const BITMAP_WINDOW_DAYS   = 128;
const REBASE_SLACK         = 30;
const BITMAP_BYTES         = Math.ceil((BITMAP_WINDOW_DAYS + REBASE_SLACK) / 8);

// Legacy frontmatter keys removed after migration.
const RETIRED_FM_KEYS = ['timesToday', 'subExternal', 'penaltyStreak', 'streakSchedule'];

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
    revisionEnabled: false,
    revisionScoredProperty: 'marksScored',
    revisionCompletedProperty: 'marksCompleted',
    revisionErrorLogPath: 'subjects/{subjectName}/error log.md',
    // Selected sub-habits whose incomplete state can remove that day's XP.
    nonNegotiables: [],
    flexModeActive: false,
    pauseCooldownInSlump: true,
    pythonScriptPath: '',
    pythonExecutable: 'python3',
    remindersEnabled: true,
    atRiskWarningsEnabled: true,
    atRiskLeadMins: 30,
    openDashboardOnStartup: false,
};

/* ── Required frontmatter defaults ──────────────────────────── */
// Compactable defaults are supplied in memory instead of written to the note.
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
    totalChecks:        0,
    verifiedChecks:     0,
};
const COMPACTABLE_FM_DEFAULTS = {
    icon:               '❓',
    target:             [0,1,2,3,4,5,6],
    level:              1,
    xp:                 0,
    slotsDoneToday:     [],
    streakCurrent:      0,
    streakBest:         0,
    lastCompletedDate:  null,
    totalCompletions:   0,
    totalChecks:        0,
    verifiedChecks:     0,
};
// Bitmap fields need a date-dependent default and are handled in ensureHabitFormat.

/* ── Time validation ────────────────────────────────────────── */
function isValidTime(str) {
    if (!/^\d{1,2}:\d{2}$/.test(str)) return false;
    const [h, m] = str.split(':').map(Number);
    return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

// Normalise a sub-habit time to any, chain, a time, or a time range.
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
function currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, todayKey) {
    if (!streakCurrent || !lastCompletedDate) return 0;
    if (lastCompletedDate === todayKey) return streakCurrent;
    return lastCompletedDate === previousScheduledDate(todayKey, activeDays) ? streakCurrent : 0;
}

// Update the streak when all of today's slots are complete.
function bumpStreakOnComplete(state, activeDays, todayKey) {
    if (state.lastCompletedDate === todayKey) return; // already counted today
    const prevScheduled = previousScheduledDate(todayKey, activeDays);
    state.streakCurrent      = (state.lastCompletedDate === prevScheduled) ? state.streakCurrent + 1 : 1;
    state.lastCompletedDate  = todayKey;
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
    for (let i = 0; i < pairs; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
    return bytes;
}
function bytesToHex(bytes) {
    let hex = '';
    bytes.forEach(byte => { hex += Number(byte).toString(16).padStart(2, '0'); });
    return hex;
}

function createSlotId() {
    return `slot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function slotKey(slot, index) {
    return slot?.id || slot?.raw || `${slot?.type ?? 'any'}${index}`;
}

function habitSlotRef(habit, slot, index) {
    return `${habit.file.path}::${slot?.id || slotKey(slot, index)}`;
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

function normalizeMonthlyHistory(history) {
    if (!Array.isArray(history)) return [];
    const byMonth = new Map();
    history.forEach(entry => {
        if (!entry || !/^\d{4}-\d{2}$/.test(entry.month)) return;
        const level = Number(entry.level), xp = Number(entry.xp);
        if (!Number.isFinite(level) || level < 1 || !Number.isFinite(xp) || xp < 0) return;
        byMonth.set(entry.month, { month: entry.month, level, xp });
    });
    return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-12);
}

/* ── Cooldown helpers ───────────────────────────────────────── */
function momentInCooldown(m, settings) {
    if (!isValidTime(settings.cooldownStart) || !isValidTime(settings.cooldownEnd)) return false;
    const start = moment(settings.cooldownStart, 'HH:mm');
    const end   = moment(settings.cooldownEnd,   'HH:mm');
    if (start.isAfter(end)) return m.isSameOrAfter(start) || m.isSameOrBefore(end);
    return m.isSameOrAfter(start) && m.isSameOrBefore(end);
}

// Set from loaded habits: no fully completed day in over a week pauses cooldown.
let _cooldownPaused = false;

function isInCooldown(settings) {
    if (_cooldownPaused && settings.pauseCooldownInSlump !== false) return false;
    return momentInCooldown(hrNow(), settings);
}

function isCooldownPaused(settings) {
    return _cooldownPaused && settings.pauseCooldownInSlump !== false;
}

// True when none of today and the previous 7 days had every scheduled habit completed.
// Days before a habit note existed don't count, so a fresh setup isn't treated as a slump.
function detectSlump(habits, now = hrNow()) {
    for (let offset = 0; offset <= 7; offset++) {
        const day = now.clone().subtract(offset, 'days');
        const key = day.format(DATE_FMT);
        const scheduled = habits.filter(h => h.activeDays.includes(day.day())
            && (!h.file.stat?.ctime || moment(h.file.stat.ctime).isSameOrBefore(day, 'day')));
        if (!scheduled.length) return false;
        if (scheduled.every(h => h.instanceSet.has(key))) return false;
    }
    return true;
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

// Flex Mode lets timed slots be checked in outside their normal time window.
function isFlexModeActive(settings) {
    return settings.flexModeActive === true;
}

// A chain slot unlocks after every preceding slot is complete.
function isChainUnlocked(h, slotIdx, doneSlotsSet, globalDoneKeys = null) {
    for (let i = 0; i < slotIdx; i++) {
        const prior = h.slots[i];
        if (!prior) continue;
        const key = slotKey(prior, i);
        if (!doneSlotsSet.has(key)) return false;
    }
    const dependency = h.slots[slotIdx]?.dependsOn;
    if (!dependency) return true;
    return globalDoneKeys?.has(dependency) ?? false;
}

function chainMultiplier(slot, slotIdx) {
    if (slot?.type !== 'chain') return 1;
    return 1 + (slotIdx + (slot.dependsOn ? 1 : 0)) * CHAIN_BONUS_PER_LINK;
}

// Apply chain and cooldown rules for one slot.
function fullSlotGate(h, slot, slotIdx, doneSlotsSet, settings, globalDoneKeys = null) {
    if (slot.type === 'chain' && !isChainUnlocked(h, slotIdx, doneSlotsSet, globalDoneKeys)) {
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
function normalizeSlotDays(value) {
    if (Array.isArray(value)) {
        const days = [...new Set(value
            .filter(day => Number.isInteger(day) || (typeof day === 'string' && /^\d$/.test(day)))
            .map(Number)
            .filter(day => WEEK_DAYS.includes(day)))].sort((a, b) => a - b);
        return days;
    }
    if (value === 'weekdays') return [1, 2, 3, 4, 5];
    if (value === 'weekends') return [0, 6];
    return [...WEEK_DAYS];
}

function slotRecords(fm) {
    const source = Array.isArray(fm.subHabits) ? fm.subHabits : [];
    const hasCompactStrings = fm.plannedTime == null && source.some(item =>
        typeof item === 'string' && (/@/.test(item) || /\[(weekdays|weekends)]\s*$/i.test(item)));
    const hasLegacyMetadata = Array.isArray(fm.slotIds) || Array.isArray(fm.subAction)
        || Array.isArray(fm.subDependsOn) || Array.isArray(fm.subHabitDays);
    if (source.some(item => item && typeof item === 'object' && !Array.isArray(item))
        || hasCompactStrings
        || (fm.plannedTime == null && !hasLegacyMetadata && source.length)) {
        return source.map((sourceItem, index) => {
            if (typeof sourceItem === 'string') {
                const mode = sourceItem.match(/\s+\[(weekdays|weekends)]\s*$/i)?.[1]?.toLowerCase() || 'all';
                const withoutMode = sourceItem.replace(/\s+\[(weekdays|weekends)]\s*$/i, '');
                const at = withoutMode.lastIndexOf('@');
                return {
                    id: '', name: (at < 0 ? withoutMode : withoutMode.slice(0, at)).trim(),
                    time: at < 0 ? 'any' : withoutMode.slice(at + 1).trim(),
                    days: normalizeSlotDays(mode), action: '', dependsOn: '', origin: index,
                };
            }
            const item = sourceItem && typeof sourceItem === 'object' && !Array.isArray(sourceItem)
                ? sourceItem
                : {};
            return {
                id: typeof item.id === 'string' ? item.id : '',
                name: String(item.name ?? ''),
                time: String(item.time ?? 'any'),
                days: normalizeSlotDays(item.days),
                action: String(item.action ?? ''),
                dependsOn: String(item.dependsOn ?? ''),
                origin: index,
            };
        });
    }

    const times = fm.plannedTime == null ? [] : Array.isArray(fm.plannedTime) ? fm.plannedTime : [fm.plannedTime];
    const ids = Array.isArray(fm.slotIds) ? fm.slotIds : [];
    const actions = Array.isArray(fm.subAction) ? fm.subAction : [];
    const dependencies = Array.isArray(fm.subDependsOn) ? fm.subDependsOn : [];
    const dayModes = Array.isArray(fm.subHabitDays) ? fm.subHabitDays : [];
    const count = Math.max(source.length, times.length, 1);
    return Array.from({ length: count }, (_, index) => ({
        id: typeof ids[index] === 'string' ? ids[index] : '',
        name: String(source[index] ?? ''),
        time: String(times[index] ?? 'any'),
        days: normalizeSlotDays(dayModes[index]),
        action: typeof actions[index] === 'string' ? actions[index] : '',
        dependsOn: typeof dependencies[index] === 'string' ? dependencies[index] : '',
        origin: index,
    }));
}

function parseSlots(fm, dateKey = hrNow().format(DATE_FMT), includeAllDays = false) {
    const day = moment(dateKey, DATE_FMT).day();
    const slots = slotRecords(fm)
        .filter(record => includeAllDays || record.days.includes(day))
        .map(record => {
            const s = String(record.time ?? 'any').trim().toLowerCase();
            const name = record.name;
            const m = {
                id: record.id,
                action: record.action,
                dependsOn: record.dependsOn,
                days: record.days,
                origin: record.origin,
            };
            if (s === 'any') return { type: 'any', name, ...m };
            if (s === 'chain') return { type: 'chain', name, ...m };
            if (/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(s)) {
                const [startStr, endStr] = s.split('-');
                return { type: 'range', raw: s, startStr, endStr, name, ...m };
            }
            if (/^\d{1,2}:\d{2}$/.test(s)) return { type: 'point', raw: s, name, ...m };
            return { type: 'any', name, ...m };
        });
    // Repair IDs are generated when the file is migrated/saved.
    const normalizedSlots = slots.map((slot, index) => ({
        ...slot,
        id: slot.id || slot.raw || `${slot.type}${index}`,
    }));
    // 'any' and 'chain' slots do not define a clock schedule.
    return {
        timeless: normalizedSlots.every(slot => slot.type === 'any' || slot.type === 'chain'),
        slots: normalizedSlots,
        timesPerDay: normalizedSlots.length,
    };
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
        if (opts.attr) Object.entries(opts.attr).forEach(([key, value]) => child.setAttribute(key, String(value)));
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

// Expand a compact row into its full card.
function wireHoverExpand(wrapper, compactEl, expandEl, renderExpanded) {
    let expanded = false;
    let cleanupTimer, stackingTimer;
    const compactHeight = wrapper.offsetHeight || 68;
    const collapse = () => {
        if (!expanded) return;
        expanded = false;
        wrapper.dispatchEvent(new CustomEvent('hr-card-collapse', { bubbles: true }));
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
        wrapper.dispatchEvent(new CustomEvent('hr-card-expand', { bubbles: true }));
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
    // Click (or Enter/Space) toggles; clicking outside or Escape closes. The pill and
    // label stop propagation, so they check in / open the note without expanding.
    compactEl.setAttribute('role', 'button');
    compactEl.setAttribute('tabindex', '0');
    compactEl.setAttribute('aria-expanded', 'false');
    compactEl.addEventListener('click', () => (expanded ? collapse() : expand()));
    compactEl.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        expanded ? collapse() : expand();
    });
    const onOutside = event => { if (!wrapper.contains(event.target)) collapse(); };
    const onEscape = event => { if (event.key === 'Escape') collapse(); };
    wrapper.addEventListener('hr-card-expand', () => {
        compactEl.setAttribute('aria-expanded', 'true');
        window.setTimeout(() => {
            if (!expanded) return;
            document.addEventListener('pointerdown', onOutside, true);
            document.addEventListener('keydown', onEscape);
        }, 0);
    });
    wrapper.addEventListener('hr-card-collapse', () => {
        compactEl.setAttribute('aria-expanded', 'false');
        document.removeEventListener('pointerdown', onOutside, true);
        document.removeEventListener('keydown', onEscape);
    });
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
    const previous = _frontmatterQueues.get(file.path);
    const process = async () => {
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
    };
    const task = (async () => {
        if (previous) await previous.catch(() => {});
        return await process();
    })();
    _frontmatterQueues.set(file.path, task);
    try { return await task; }
    finally { if (_frontmatterQueues.get(file.path) === task) _frontmatterQueues.delete(file.path); }
}

async function ensureHabitFormat(app, file, fm, basename, backups) {
    // Use live frontmatter to avoid overwriting newer synced data from cache.
    let appliedMissing = null;
    let removedAny     = false;
    const compactedKeys = new Set();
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
                const legacyChecks = Number(f.totalCompletions);
                missing[key] = key === 'title' ? basename
                    : (fromBackup ? backup[key]
                        : key === 'totalChecks' && Number.isFinite(legacyChecks) ? legacyChecks : def);
            }
        }
        if (Object.keys(missing).length) appliedMissing = missing;
        const missingToPersist = Object.fromEntries(Object.entries(missing).filter(([key, value]) =>
            !(key in COMPACTABLE_FM_DEFAULTS)
            || JSON.stringify(value) !== JSON.stringify(COMPACTABLE_FM_DEFAULTS[key])));
        if (Object.keys(missingToPersist).length) Object.assign(f, missingToPersist);

        if (!f.bitmapEpoch && backup?.bitmapEpoch) { f.bitmapEpoch = backup.bitmapEpoch; appliedMissing = { ...appliedMissing, bitmapEpoch: backup.bitmapEpoch }; }
        if (!f.completionBitmap && backup?.completionBitmap) { f.completionBitmap = backup.completionBitmap; appliedMissing = { ...appliedMissing, completionBitmap: backup.completionBitmap }; }
        let monthlyHistory = normalizeMonthlyHistory(f.monthlyHistory ?? backup?.monthlyHistory);
        const currentMonth = hrNow().format('YYYY-MM');
        if (f.monthlyPeriod && f.monthlyPeriod !== currentMonth
            && /^\d{4}-\d{2}$/.test(f.monthlyPeriod)) {
            monthlyHistory = normalizeMonthlyHistory([
                ...monthlyHistory,
                { month: f.monthlyPeriod, level: Number(f.monthlyLevel), xp: Number(f.monthlyXp) },
            ]);
        }
        if (monthlyHistory.length && JSON.stringify(monthlyHistory) !== JSON.stringify(f.monthlyHistory)) {
            f.monthlyHistory = monthlyHistory;
            appliedMissing = { ...appliedMissing, monthlyHistory };
        } else if (!monthlyHistory.length && 'monthlyHistory' in f) {
            delete f.monthlyHistory;
            compactedKeys.add('monthlyHistory');
            removedAny = true;
        }

        for (const [key, defaultValue] of Object.entries(COMPACTABLE_FM_DEFAULTS)) {
            if (key in f && JSON.stringify(f[key]) === JSON.stringify(defaultValue)) {
                delete f[key];
                compactedKeys.add(key);
                removedAny = true;
            }
        }
        const todayKey = hrNow().format(DATE_FMT);
        if (typeof f.timesTodayDate === 'string'
            && /^\d{4}-\d{2}-\d{2}$/.test(f.timesTodayDate)
            && f.timesTodayDate < todayKey) {
            delete f.slotsDoneToday;
            delete f.timesTodayDate;
            compactedKeys.add('slotsDoneToday');
            compactedKeys.add('timesTodayDate');
            removedAny = true;
        }

        const legacyFields = ['plannedTime', 'subAction', 'slotIds', 'subDependsOn', 'subHabitDays'];
        const hasLegacyFields = legacyFields.some(key => key in f);
        const records = slotRecords(f);
        const oldSlots = parseSlots(f, hrNow().format(DATE_FMT), true).slots;
        const usedIds = new Set();
        const normalized = records.map(record => {
            let id = record.id || createSlotId();
            if (usedIds.has(id)) id = createSlotId();
            usedIds.add(id);
            return {
                id,
                name: record.name,
                time: record.time,
                ...(record.days.length < WEEK_DAYS.length ? { days: record.days } : {}),
                ...(record.action ? { action: record.action } : {}),
                ...(record.dependsOn ? { dependsOn: record.dependsOn } : {}),
            };
        });
        const isCanonical = Array.isArray(f.subHabits)
            && f.subHabits.every(item => item && typeof item === 'object' && !Array.isArray(item))
            && !hasLegacyFields;
        if (!isCanonical || JSON.stringify(normalized) !== JSON.stringify(f.subHabits)) {
            const keyMap = new Map();
            oldSlots.forEach((slot, index) => {
                const id = normalized[index]?.id;
                if (!id) return;
                keyMap.set(slot.id, id);
                keyMap.set(slot.raw ?? `${slot.type}${index}`, id);
            });
            if (Array.isArray(f.slotsDoneToday)) {
                f.slotsDoneToday = [...new Set(f.slotsDoneToday.map(key => keyMap.get(key) ?? key))];
                appliedMissing = { ...appliedMissing, slotsDoneToday: f.slotsDoneToday };
            }
            f.subHabits = normalized;
            for (const key of legacyFields) delete f[key];
            appliedMissing = { ...appliedMissing, subHabits: normalized };
            removedAny = true;
        }

        for (const key of RETIRED_FM_KEYS) {
            if (key in f) { delete f[key]; removedAny = true; }
        }
        if ('complete_instances' in f) { delete f.complete_instances; removedAny = true; }
    });

    if (ok && appliedMissing) Object.assign(fm, appliedMissing);
    if (ok && removedAny) {
        delete fm.complete_instances;
        for (const key of RETIRED_FM_KEYS) delete fm[key];
        for (const key of compactedKeys) delete fm[key];
    }
}

const _formatCheckedStamps = new Map();

function fillHabitDefaults(fm, basename, backup) {
    for (const [key, def] of Object.entries(REQUIRED_FM)) {
        if (fm[key] !== undefined && fm[key] !== null) continue;
        const legacyChecks = Number(fm.totalCompletions);
        fm[key] = key === 'title' ? basename
            : backup && backup[key] !== undefined && backup[key] !== null ? backup[key]
                : key === 'totalChecks' && Number.isFinite(legacyChecks) ? legacyChecks : def;
    }
}

async function loadHabitData(app, file, backups, dateKey = hrNow().format(DATE_FMT)) {
    const fm    = { ...(app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
    const today = dateKey;

    // Rewriting every habit note on every refresh is the main source of lag; only
    // re-run the format pass after the file or the day changes.
    const stamp = () => `${hrNow().format(DATE_FMT)}|${file.stat?.mtime}`;
    const before = stamp();
    if (_formatCheckedStamps.get(file.path) === before) {
        fillHabitDefaults(fm, file.basename, backups?.[file.path]);
    } else {
        await ensureHabitFormat(app, file, fm, file.basename, backups);
        if (stamp() === before) _formatCheckedStamps.set(file.path, before);
    }

    const activeDays = (Array.isArray(fm.target) ? fm.target : [fm.target ?? 0]).map(Number);
    const { timeless, slots, timesPerDay } = parseSlots(fm, today);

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
    let totalChecks = Number(fm.totalChecks);
    if (!Number.isFinite(totalChecks) || totalChecks < 0) totalChecks = totalCompletions;
    let verifiedChecks = Number(fm.verifiedChecks);
    if (!Number.isFinite(verifiedChecks) || verifiedChecks < 0) verifiedChecks = 0;

    // Monthly XP resets by period stamp; penalties never affect lifetime XP.
    const monthKey = moment(today, DATE_FMT).format('YYYY-MM');
    const monthCurrent = fm.monthlyPeriod === monthKey;
    let monthlyLevel = monthCurrent ? Number(fm.monthlyLevel) : 1;
    if (!Number.isFinite(monthlyLevel) || monthlyLevel < 1) monthlyLevel = 1;
    let monthlyXp = monthCurrent ? Number(fm.monthlyXp) : 0;
    if (!Number.isFinite(monthlyXp) || monthlyXp < 0) monthlyXp = 0;
    const monthlyHistory = normalizeMonthlyHistory(fm.monthlyHistory);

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
        streak: currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, today),
        streakCurrent, streakBest, lastCompletedDate, totalCompletions, totalChecks, verifiedChecks,
        missed: countMissedDays(activeDays, lastCompletedDate, today),
        level, xp, xpNeeded: xpForLevel(level),
        monthlyLevel, monthlyXp, monthlyXpNeeded: xpForLevel(monthlyLevel), monthKey,
        monthlyHistory,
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
        monthlyHistory:    liveState.monthlyHistory,
        monthlyPeriod:     liveState.monthKey,
        slotsDoneToday:    liveState.slotsDoneToday,
        timesTodayDate:    h.todayKey,
        xpToday:           liveState.xpToday,
        xpTodayDate:       liveState.xpTodayDate,
        xpTodayPeriod:     liveState.xpTodayPeriod,
        streakCurrent:     liveState.streakCurrent,
        streakBest:        liveState.streakBest,
        lastCompletedDate: liveState.lastCompletedDate,
        totalCompletions:  liveState.totalCompletions,
        totalChecks:       liveState.totalChecks,
        verifiedChecks:    liveState.verifiedChecks,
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
        totalChecks:       liveState.totalChecks,
        verifiedChecks:    liveState.verifiedChecks,
        level:             liveState.level,
        xp:                liveState.xp,
        monthlyXp:         liveState.monthlyXp,
        monthlyLevel:      liveState.monthlyLevel,
        monthlyHistory:    liveState.monthlyHistory,
        monthlyPeriod:     liveState.monthKey,
        bitmapEpoch:       liveState.bitmapEpoch,
        completionBitmap:  liveState.bitmapHex,
    };
}

function snapshotLiveState(liveState) {
    return {
        ...liveState,
        set: new Set(liveState.set),
        monthlyHistory: [...liveState.monthlyHistory],
        slotsDoneToday: [...liveState.slotsDoneToday],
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
        monthlyHistory:    [...h.monthlyHistory],
        monthKey:          h.monthKey,
        slotsDoneToday:    [...h.slotsDoneToday],
        xpToday:           h.xpToday,
        xpTodayDate:       h.xpTodayDate,
        xpTodayPeriod:     h.xpTodayPeriod,
        streakCurrent:     h.streakCurrent,
        streakBest:        h.streakBest,
        lastCompletedDate: h.lastCompletedDate,
        totalCompletions:  h.totalCompletions,
        totalChecks:       h.totalChecks,
        verifiedChecks:    h.verifiedChecks,
        bitmapHex:         h.bitmapHex,
        bitmapEpoch:       h.bitmapEpoch,
    };
}

// Apply check-in rewards to lifetime and monthly XP.
function applyCheckin(h, liveState, penalty = false, waterMultiplier = 1, chainMultiplier = 1, comboBonus = 0, revisionMultiplier = 1) {
    liveState.totalChecks = (liveState.totalChecks || 0) + 1;
    liveState.verifiedChecks = (liveState.verifiedChecks || 0) + 1;
    const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
    const base = xpPerPress(streak, penalty);
    const chainBonus = base * (chainMultiplier - 1);
    const waterBonus = (base + chainBonus) * (waterMultiplier - 1);
    const revisionBonus = (base + chainBonus) * (revisionMultiplier - 1);
    const randomBonus = Math.random() < RANDOM_REWARD_CHANCE
        ? 1 + Math.floor(Math.random() * RANDOM_REWARD_MAX_XP)
        : 0;
    const earned = base + chainBonus + waterBonus + revisionBonus + randomBonus + comboBonus;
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
    const newStreak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
    const achievement = finished && [7, 30, 365].includes(newStreak) ? newStreak : null;
    return {
        earned, finished, base, streakBonus: base - BASE_XP, waterBonus, revisionBonus, chainBonus, randomBonus, comboBonus,
        leveledUp: liveState.level > previousLifetimeLevel || liveState.monthlyLevel > previousMonthlyLevel,
        achievement,
    };
}

function formatXPBreakdown(result) {
    const parts = [`base ${BASE_XP}`];
    if (result.streakBonus > 0) parts.push(`streak +${result.streakBonus.toFixed(1)}`);
    if (result.waterBonus > 0) parts.push(`water +${result.waterBonus.toFixed(1)}`);
    if (result.revisionBonus > 0) parts.push(`revision +${result.revisionBonus.toFixed(1)}`);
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
        const locked = slot.type === 'chain' && !isDone
            && !isChainUnlocked(h, i, doneSlots, opts.globalDoneKeys);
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
        const pill     = pillWrap.createEl('div', { cls: 'habit-checkin-pill habit-pill-sm' + (isDone ? ' hcp-done' : '')
            + (!isDone && onPill ? ' hcp-clickable' : '') });
        if (!isDone && onPill) {
            const next = h.slots.find((slot, i) => !liveState.slotsDoneToday.includes(slotKey(slot, i)));
            pill.setAttribute('title', `Check in${next?.name ? `: ${next.name}` : ''}`);
        }

        for (let seg = 0; seg < total; seg++) {
            if (seg > 0) pill.createEl('div', { cls: 'hcp-divider' });
            const segEl = pill.createEl('div', { cls: 'hcp-segment' + (isDone ? ' hcp-done-seg' : seg < done ? ' hcp-filled' : '') });
            if (seg === 0) {
                if (isDone)       segEl.textContent = '✓';
                else if (done > 0) segEl.textContent = `${done}/${total}`;
                else {
                    const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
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
    const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.activeDays, h.todayKey);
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
        const close = title.createEl('button', { cls: 'habit-card-close', text: '✕' });
        close.setAttribute('type', 'button');
        close.setAttribute('aria-label', 'Close');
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
    ring.setAttribute('aria-label', `Monthly level ${liveState.monthlyLevel} · lifetime level ${liveState.level}`);
    if (opts.app) {
        ring.addClass('habit-ring-click');
        ring.setAttribute('title', `Open ${h.label}`);
        ring.onclick = () => openHabitFile(opts.app, h.file);
    }

    left.createEl('div', { cls: 'habit-streak-line' }).innerHTML = `<span class="streak-val">${streak}</span> 🔥`;
    if (opts.slotLabel) left.createEl('div', { cls: 'habit-slot-label', text: opts.slotLabel });
    if (h.missed > 2)   left.createEl('div', { cls: 'habit-warn', text: `⚠ Missed ${h.missed}d` });
    if (opts.penalty)   left.createEl('div', { cls: 'habit-warn', text: '⏰ Late', attr: { title: 'Outside its time window: no streak bonus' } });
    if (opts.windDown)  left.createEl('div', { cls: 'habit-warn', text: '🌙', attr: { title: 'Wind-down habit: can be checked in during cooldown' } });

    if (h.todayActive && h.slots.length > 0) {
        const right = wrap.createEl('div', { cls: 'habit-info-right' });
        right.appendChild(buildSubHabitChips(h, liveState, h.slots, doneSlots, onSegPress, {
            penalty: opts.penalty,
            app: opts.app,
            nonNegotiables: opts.nonNegotiables,
            globalDoneKeys: opts.globalDoneKeys,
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
        this._openCards    = 0;
        this._renderPending = false;
    }
    getViewType() { return VIEW_TYPE_DASHBOARD; }

    // A re-render rebuilds every card, so wait until no card is open or animating;
    // otherwise the card under the pointer collapses mid-interaction.
    requestRender(force = false) {
        if (!force && (this._animating || this._openCards > 0)) {
            this._renderPending = true;
            return;
        }
        this._renderPending = false;
        this._render().catch(error => {
            console.error('[HabitRadar] dashboard render failed:', error);
            new Notice('Habit Radar: could not refresh the dashboard.');
        });
    }

    _flushPendingRender() {
        window.clearTimeout(this._flushTimer);
        this._flushTimer = window.setTimeout(() => {
            if (this._renderPending) this.requestRender();
        }, 250);
    }

    _watchCards(root) {
        if (this._cardsWatched === root) return;
        this._cardsWatched = root;
        root.addEventListener('hr-card-expand', () => { this._openCards++; });
        root.addEventListener('hr-card-collapse', () => {
            this._openCards = Math.max(0, this._openCards - 1);
            if (!this._openCards) this._flushPendingRender();
        });
    }

    async onClose() {
        window.clearTimeout(this._flushTimer);
    }
    getDisplayText() { return 'Habit Dashboard'; }
    getIcon() { return 'layout-dashboard'; }

    async _render() {
        await this.plugin.metadataReady;
        const sequence = (this._renderSequence || 0) + 1;
        this._renderSequence = sequence;
        const s      = this.plugin.settings;
        const habits = await loadHabits(this.app, s.habitFolder, this.plugin.habitBackups);
        if (sequence !== this._renderSequence) return;
        this.plugin._updateCooldownPause(habits);
        this._doneSubHabitKeys = new Set();
        habits.forEach(habit => habit.slots.forEach((slot, index) => {
            if (habit.slotsDoneToday.includes(slotKey(slot, index))) {
                this._doneSubHabitKeys.add(habitSlotRef(habit, slot, index));
            }
        }));
        const root   = this.containerEl.children[1];
        const scrollTop = root.querySelector('.habit-dashboard-scroll')?.scrollTop ?? 0;
        this._watchCards(root);
        this._openCards = 0;
        root.empty();
        root.addClass('habit-dashboard-view');
        const scroll = root.createEl('div', { cls: 'habit-dashboard-scroll' });
        window.requestAnimationFrame(() => { if (scroll.isConnected) scroll.scrollTop = scrollTop; });

        this._buildCooldownStarted(scroll);
        if (s.flexModeActive) {
            scroll.createEl('div', { cls: 'habit-flex-mode-banner', text: 'Flex Mode is active' });
        }
        const today = hrNow();
        const dow = today.day();
        const scheduled = habits.filter(h => h.activeDays.includes(dow) && h.slots.length > 0);
        this._buildNonNegotiableSummary(scroll, habits);
        if (s.waterEnabled) this._buildWaterCard(scroll);
        if (s.revisionEnabled) this._buildRevisionCard(scroll);
        if (isInCooldown(s)) {
            this._buildDailyCompletionSummary(scroll, habits, today);
            return;
        }

        if (!habits.length) {
            scroll.createEl('p', { text: `⚠️ No habits found in ${s.habitFolder}`,
                attr: { style: 'color:var(--text-muted);padding:20px;text-align:center;' } });
            return;
        }

        const timeless = scheduled.filter(h => h.timeless);
        const timed    = scheduled.filter(h => !h.timeless);

        if (timeless.length) {
            scroll.createEl('div', { cls: 'habit-section-label', text: '☀' });
            timeless.forEach(h => this._buildTimelessRow(scroll, h));
        }
        if (timed.length) {
            scroll.createEl('div', { cls: 'habit-section-label', text: '◷' });
            this._buildTimeline(scroll, timed);
        }
    }

    _buildCooldownStarted(container) {
        if (isCooldownPaused(this.plugin.settings) && momentInCooldown(hrNow(), this.plugin.settings)) {
            container.createEl('div', { cls: 'habit-cooldown-banner habit-cooldown-paused',
                text: '🌙 Cooldown paused: no full day in over a week. Finish every habit today to bring it back.' });
            return;
        }
        if (!isInCooldown(this.plugin.settings)) return;
        const time = this.plugin.settings.cooldownStart;
        const banner = container.createEl('div', { cls: 'habit-cooldown-banner' });
        banner.createEl('span', { text: `🌙 Cooldown active since ${time}` });
    }

    _buildDailyCompletionSummary(container, habits, today) {
        const section = container.createEl('section', { cls: 'hr-daily-completion' });
        section.createEl('h3', { cls: 'hr-daily-completion-title', text: 'Daily completion' });
        const days = [
            { label: 'Today', date: today.clone() },
            { label: 'Yesterday', date: today.clone().subtract(1, 'day') },
            { label: 'A week ago', date: today.clone().subtract(7, 'days') },
        ];
        const currentPercent = this._completionForDate(habits, days[0].date);
        const cards = section.createEl('div', { cls: 'hr-daily-completion-cards' });
        days.forEach(({ label, date }, index) => {
            const progress = index === 0 ? currentPercent : this._completionForDate(habits, date);
            const card = cards.createEl('div', { cls: 'hr-daily-completion-card' });
            card.setAttribute('aria-label', `${label}: ${progress.percent}% (${progress.completed} of ${progress.scheduled} habits)`);
            const ring = card.createEl('div', { cls: 'hr-daily-completion-ring' });
            const radius = 28;
            const circumference = 2 * Math.PI * radius;
            const filled = circumference * progress.percent / 100;
            ring.innerHTML = `<svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r="${radius}" fill="none" stroke="var(--hr-track)" stroke-width="5"/>
        <circle cx="32" cy="32" r="${radius}" fill="none" stroke="var(--hr-accent)" stroke-width="5"
          stroke-dasharray="${filled.toFixed(2)} ${circumference.toFixed(2)}"
          stroke-linecap="round" transform="rotate(-90 32 32)"/>
      </svg><span>${progress.percent}%</span>`;
            card.createEl('strong', { text: label });
            card.createEl('span', {
                cls: 'hr-daily-completion-count',
                text: progress.scheduled ? `${progress.completed}/${progress.scheduled} habits` : 'No habits scheduled',
            });
            if (index > 0 && currentPercent.scheduled && progress.scheduled) {
                const difference = progress.percent - currentPercent.percent;
                card.createEl('span', {
                    cls: 'hr-daily-completion-difference',
                    text: `${difference > 0 ? '+' : ''}${difference} pp vs today`,
                });
            }
        });
    }

    _completionForDate(habits, date) {
        const dateKey = date.format(DATE_FMT);
        const scheduled = habits.filter(habit => habit.activeDays.includes(date.day()));
        const completed = scheduled.filter(habit => habit.instanceSet.has(dateKey)).length;
        return {
            scheduled: scheduled.length,
            completed,
            percent: scheduled.length ? Math.round(completed / scheduled.length * 100) : 0,
        };
    }

    _buildStatistics(container, habits) {
        const month = hrNow().format('YYYY-MM');
        const stats = habits.map(habit => {
            const start = moment(month, 'YYYY-MM').startOf('month');
            const end = hrNow().startOf('day');
            let scheduled = 0, completed = 0;
            for (let day = start.clone(); day.isSameOrBefore(end, 'day'); day.add(1, 'day')) {
                if (!habit.activeDays.includes(day.day())) continue;
                scheduled++;
                if (habit.instanceSet.has(day.format(DATE_FMT))) completed++;
            }
            return { habit, scheduled, completed, rate: scheduled ? completed / scheduled : 0 };
        });
        const ranked = stats.filter(item => item.scheduled > 0).sort((a, b) => b.rate - a.rate);
        const summary = container.createEl('section', { cls: 'hr-stats-summary' });
        const monthlyLevel = calcOverallMonthlyLevel(habits);
        const lifetimeLevel = calcOverallLevel(habits);
        const levelCard = summary.createEl('div', { cls: 'hr-stat-card' });
        levelCard.createEl('span', { cls: 'hr-stat-label', text: `${hrNow().format('MMMM')} level` });
        levelCard.createEl('strong', { text: `Lv ${monthlyLevel.level}` });
        levelCard.createEl('span', { cls: 'hr-stat-detail', text: `${monthlyLevel.xp} / ${monthlyLevel.xpNeeded} XP · lifetime Lv ${lifetimeLevel.level}` });

        const top = ranked[0], bottom = ranked[ranked.length - 1];
        [[top, 'Best habit'], [bottom, 'Needs attention']].forEach(([item, label]) => {
            const card = summary.createEl('div', { cls: 'hr-stat-card' });
            card.createEl('span', { cls: 'hr-stat-label', text: label });
            card.createEl('strong', { text: item ? `${item.habit.icon} ${item.habit.label}` : 'No scheduled habits' });
            card.createEl('span', { cls: 'hr-stat-detail', text: item ? `${Math.round(item.rate * 100)}% · ${item.completed}/${item.scheduled} scheduled days` : 'Add scheduled habits to see a ranking' });
        });

        container.createEl('h3', { cls: 'hr-stats-heading', text: 'Level comparison by month' });
        const historyByMonth = new Map();
        habits.forEach(habit => habit.monthlyHistory.forEach(entry => {
            if (!historyByMonth.has(entry.month)) historyByMonth.set(entry.month, new Map());
            historyByMonth.get(entry.month).set(habit.file.path, entry);
        }));
        historyByMonth.set(month, new Map(habits.map(habit => [habit.file.path, {
            month, level: habit.monthlyLevel, xp: habit.monthlyXp,
        }])));
        const comparisons = [...historyByMonth.keys()].sort().slice(-6).reverse().map(key => {
            const snapshots = historyByMonth.get(key);
            const covered = habits.map(habit => snapshots.get(habit.file.path)).filter(Boolean);
            return { key, covered: covered.length, total: habits.length, level: covered.length ? pooledLevel(covered, 'xp', 'level').level : 1 };
        });
        const maxLevel = Math.max(1, ...comparisons.map(item => item.level));
        const chart = container.createEl('div', { cls: 'hr-level-history' });
        if (!comparisons.length || !habits.length) {
            chart.createEl('p', { cls: 'hr-stats-empty', text: 'Monthly level history will appear as you use Habit Radar.' });
        } else {
            comparisons.forEach(item => {
                const row = chart.createEl('div', { cls: 'hr-level-history-row' });
                const label = moment(item.key, 'YYYY-MM').format('MMM YYYY');
                row.createEl('span', { cls: 'hr-level-month', text: label });
                const track = row.createEl('div', { cls: 'hr-level-track' });
                track.createEl('div', { attr: { style: `width:${(item.level / maxLevel * 100).toFixed(1)}%` } });
                row.createEl('strong', { cls: 'hr-level-value', text: `Lv ${item.level}` });
                if (item.covered < item.total) row.createEl('span', { cls: 'hr-stat-detail', text: `${item.covered}/${item.total} habits` });
            });
        }

        container.createEl('h3', { cls: 'hr-stats-heading', text: 'Habit breakdown' });
        const breakdown = container.createEl('div', { cls: 'hr-habit-breakdown' });
        if (!stats.length) breakdown.createEl('p', { cls: 'hr-stats-empty', text: 'No habits found.' });
        [...stats].sort((a, b) => b.rate - a.rate).forEach(({ habit, scheduled, completed, rate }) => {
            const row = breakdown.createEl('div', { cls: 'hr-breakdown-row' });
            const details = row.createEl('div', { cls: 'hr-breakdown-details' });
            details.createEl('strong', { text: `${habit.icon} ${habit.label}` });
            details.createEl('span', { text: `${completed}/${scheduled} days · ${Math.round(rate * 100)}% · Lv ${habit.monthlyLevel} monthly / Lv ${habit.level} lifetime · ${habit.streakBest} best streak` });
            const track = row.createEl('div', { cls: 'hr-breakdown-track' });
            track.createEl('div', { attr: { style: `width:${(rate * 100).toFixed(1)}%` } });
        });
    }

    _buildNonNegotiableSummary(container, habits) {
        const status = this.plugin._nonNegotiableStatus(habits);
        if (!status.items.length) return;
        const summary = container.createEl('section', { cls: 'hr-nn-summary' });
        summary.createEl('span', { cls: 'hr-nn-icon', text: '🎯', attr: { title: 'Non-negotiables' } });
        summary.createEl('span', { cls: 'hr-nn-count', text: `${status.done}/${status.total} completed` });
        const boxes = summary.createEl('div', { cls: 'hr-nn-boxes', attr: { role: 'img',
                'aria-label': `${status.done} of ${status.total} selected non-negotiables complete` } });
        status.items.forEach(item => boxes.createEl('span', {
            cls: 'hr-nn-box' + (item.done ? ' is-done' : '') + (item.notDue ? ' is-not-due' : ''),
            attr: { 'aria-hidden': 'true', title: `${item.label}: ${item.missing ? 'missing sub-habit' : item.notDue ? 'not scheduled today' : item.done ? 'complete' : 'incomplete'}` },
        }));
        const atRisk = habits
            .filter(h => h.xpTodayDate === h.todayKey
                && (h.xpTodayPeriod ?? h.monthKey) === h.monthKey)
            .reduce((total, habit) => total + (Number.isFinite(habit.xpToday) ? habit.xpToday : 0), 0);
        const incomplete = status.items.some(item => !item.notDue && !item.done);
        const todayKey = hrNow().format(DATE_FMT);
        const penaltyApplied = this.plugin.runState.nnPenaltyAppliedDate === todayKey;
        summary.createEl('span', {
            cls: 'hr-nn-risk',
            text: penaltyApplied
                ? `−${(Number(this.plugin.runState.nnPenaltyAmount) || 0).toFixed(1)} XP lost`
                : incomplete ? `−${atRisk.toFixed(1)} XP at risk` : 'XP protected',
            attr: { title: 'Monthly XP lost if all scheduled non-negotiables are not complete by one hour after cooldown starts' },
        });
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

    _buildRevisionCard(container) {
        const revision = this.plugin._revisionStatus();
        const percentage = revision.completed ? revision.scored / revision.completed * 100 : 0;
        const tracker = container.createEl('section', { cls: 'hr-water-card hr-revision-card' });
        tracker.createEl('span', { cls: 'hr-water-icon', text: '📝' });
        const heading = tracker.createEl('div', { cls: 'hr-widget-heading' });
        heading.setAttribute('aria-label', 'Revision score tracker');
        heading.createEl('strong', { text: `${revision.scored}/${revision.completed} marks` });
        heading.createEl('span', { text: `${percentage.toFixed(0)}% · ×${revision.mult.toFixed(2)}` });
        const progressRow = tracker.createEl('div', { cls: 'hr-revision-progress-row' });
        const content = progressRow.createEl('div', { cls: 'hr-water-content hr-revision-content' });
        content.createEl('div', { cls: 'hr-widget-progress' })
            .createEl('div', { attr: { style: `width:${Math.min(percentage, 100).toFixed(1)}%` } });
        const add = progressRow.createEl('button', { cls: 'hr-water-add hr-revision-add', text: '+' });
        add.setAttribute('type', 'button');
        add.setAttribute('aria-label', 'Add revision score');
        add.setAttribute('title', 'Add revision score');
        add.onclick = () => this.plugin._openRevisionScoreModal();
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
                    const { allowed, penalty } = fullSlotGate(h, slot, slotIdx, doneSlots, s, this._doneSubHabitKeys);
                    if (!allowed) return;
                    const key = slotKey(slot, slotIdx);
                    if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
                    const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
                    if (willFinish) this._animating = true;
                    const chainMult = chainMultiplier(slot, slotIdx);
                    await this._press(h, liveState, segEl, e, host, penalty, chainMult, slot.name);
                    reRenderInfo();
                    if (willFinish) animateCardDone(card, () => {
                        this._animating = false;
                        card.remove();
                        this.plugin._refreshDashboards();
                    });
                },
                { app: this.app, windDown, slotLabel, penalty: displayPenalty, nonNegotiables: s.nonNegotiables,
                    globalDoneKeys: this._doneSubHabitKeys });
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
            const gate = slotIdx >= 0
                ? fullSlotGate(h, slot, slotIdx, doneSlots, s, this._doneSubHabitKeys)
                : { allowed: false, penalty: false };
            compactEl.appendChild(buildCompactRow(h, liveState, {
                nonNegotiables: s.nonNegotiables,
                onLabel: () => openHabitFile(this.app, h.file),
                onPill: gate.allowed ? async (segEl, e, host) => {
                    if (this._pressingMap.get(h.file.path)) return;
                    const key = slotKey(slot, slotIdx);
                    if (!doneSlots.has(key)) liveState.slotsDoneToday.push(key);
                    const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
                    if (willFinish && expanded) this._animating = true;
                    const chainMult = chainMultiplier(slot, slotIdx);
                    await this._press(h, liveState, segEl, e, host, gate.penalty, chainMult, slot.name);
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
                        const gate = fullSlotGate(h, slot, slotIdx, doneSlots, s, this._doneSubHabitKeys);
                        if (!gate.allowed) return;
                        const key = slotKey(slot, slotIdx);
                        if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
                        const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
                        // Prevent the file-change refresh from interrupting the done animation.
                        if (willFinish) this._animating = true;
                        const chainMult = chainMultiplier(slot, slotIdx);
                        await this._press(h, liveState, segEl, e, host, false, chainMult, slot.name);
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
                    { app: this.app, nonNegotiables: s.nonNegotiables, onCollapse: collapse,
                        globalDoneKeys: this._doneSubHabitKeys });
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

            const isDone     = sl => doneSlots.has(slotKey(sl, h.slots.indexOf(sl)));
            const activeSlot = timedSlots.find(sl => getSlotState(sl).state === 'active' && !isDone(sl));
            const soonSlot   = timedSlots.find(sl => getSlotState(sl).state === 'soon'   && !isDone(sl));
            const nextSlot   = timedSlots.find(sl => !isDone(sl) && ['active','soon','later'].includes(getSlotState(sl).state));
            const allDone    = doneSlots.size >= h.slots.length;

            const hasLater   = timedSlots.some(sl => !isDone(sl) && getSlotState(sl).state !== 'active' && getSlotState(sl).state !== 'soon');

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
                    const { allowed, penalty } = fullSlotGate(h, slot, idx, doneSlots, s, this._doneSubHabitKeys);
                    if (!allowed) return;
                    if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
                    const chainMult = chainMultiplier(slot, idx);
                    await this._press(h, liveState, segEl, e, host, penalty, chainMult, slot.name);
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
                        const { allowed, penalty } = fullSlotGate(h, slot, slotIdx, doneSlots, s, this._doneSubHabitKeys);
                        if (!allowed) return;
                        if (!doneSlots.has(key)) { liveState.slotsDoneToday.push(key); doneSlots.add(key); }
                        const willFinish = liveState.slotsDoneToday.length >= h.timesPerDay;
                        if (willFinish) this._animating = true;
                        const chainMult = chainMultiplier(slot, slotIdx);
                        await this._press(h, liveState, segEl, e, host, penalty, chainMult, slot.name);
                        reRenderInfo(); renderCompact();
                        if (willFinish) animateCardDone(card, () => {
                            this._animating = false;
                            collapse();
                            renderCompact();
                            this.plugin._refreshDashboards();
                        });
                    } : null,
                    { app: this.app, penalty: displayPenalty, windDown, nonNegotiables: s.nonNegotiables,
                        onCollapse: collapse, globalDoneKeys: this._doneSubHabitKeys });
                inner.appendChild(infoEl);
            };
            reRenderInfo();
        };

        renderCompact();
        wireHoverExpand(wrapper, compactEl, expandEl, renderExpanded);
    }

    async _press(h, liveState, segEl, e, host, penalty = false, extraMult = 1, slotName = '') {
        if (this._pressingMap.get(h.file.path)) return;
        this._pressingMap.set(h.file.path, true);
        try {
            // Callers push the new slot key just before pressing.
            const before = snapshotLiveState(liveState);
            before.slotsDoneToday = before.slotsDoneToday.slice(0, -1);
            const isFinishing = liveState.slotsDoneToday.length >= h.timesPerDay;
            const comboBonus = this.plugin._dailyComboBonus(h.file.path, h.todayKey, isFinishing);
            const reward = applyCheckin(h, liveState, penalty, this.plugin._waterMultiplier(), extraMult, comboBonus, this.plugin._revisionMultiplier());
            const { earned } = reward;
            spawnXPToast(host ?? segEl, `+${earned.toFixed(1)} XP`, 'var(--hr-accent)', this);
            spawnPulse(e.clientX, e.clientY);

            // Keep a backup snapshot for recovery if the habit note is reverted.
            const persisted = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
            if (persisted) {
                if (reward.finished) await this.plugin._recordDailyCompletion(h.file.path, h.todayKey);
                await this.plugin.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState));
                await this.plugin._recordAchievementEvidence(h, liveState, reward);
                await this.plugin._evaluateAchievements();
                this.plugin._refreshDashboards();
            } else {
                if (reward.finished) this.plugin._releaseDailyCompletion(h.file.path, h.todayKey);
                new Notice('Habit Radar: could not save check-in, will retry next load.');
            }
            if (persisted) {
                const detail = formatXPBreakdown(reward);
                const details = [`+${earned.toFixed(1)} XP (${detail})`];
                if (reward.leveledUp) details.push(`Level up! Monthly Lv${liveState.monthlyLevel} · lifetime Lv${liveState.level}`);
                if (reward.achievement) details.push(`🏅 ${reward.achievement}-day streak milestone!`);
                this.plugin._notifyCheckin(`${h.label} · ${slotName || 'check-in'}`, details.join(' · '),
                    () => this.plugin._undoCheckin(h, before, reward.finished));
            }
        } finally {
            this._pressingMap.set(h.file.path, false);
        }
    }
}

class HabitProgressView extends ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
    }
    getViewType() { return VIEW_TYPE_PROGRESS; }
    getDisplayText() { return 'Habit Progress'; }
    getIcon() { return 'bar-chart-3'; }
    async onOpen() { this.refresh(); }
    refresh() {
        this._render().catch(error => {
            console.error('[HabitRadar] progress page refresh failed:', error);
            new Notice('Habit Radar: could not refresh progress.');
        });
    }
    async _render() {
        await this.plugin.metadataReady;
        const sequence = (this._renderSequence || 0) + 1;
        this._renderSequence = sequence;
        const root = this.contentEl;
        root.addClass('habit-progress-view');
        const habits = await loadHabits(this.app, this.plugin.settings.habitFolder, this.plugin.habitBackups);
        if (sequence !== this._renderSequence) return;
        const scroll = document.createElement('div');
        scroll.className = 'habit-progress-scroll';
        scroll.createEl('h2', { text: 'Statistics' });
        HabitDashboardView.prototype._buildStatistics.call(this, scroll, habits);
        await this._buildAchievementProgress(scroll, sequence);
        if (sequence !== this._renderSequence) return;
        const scrollTop = root.scrollTop;
        root.empty();
        root.appendChild(scroll);
        root.scrollTop = scrollTop;
    }
    async _buildAchievementProgress(container, sequence) {
        const evidence = this.plugin.runState.achievementEvidence;
        const vaultProgress = this.plugin.achievements
            ? await this.plugin.achievements.readVault() : null;
        const snapshot = this.plugin.achievements
            ? await this.plugin.buildAchievementSnapshot() : null;
        if (sequence !== this._renderSequence) return;
        container.createEl('h2', { text: 'Achievement progress' });
        if (snapshot) {
            new Setting(container)
                .setName('Lifetime level')
                .setDesc(`Level ${snapshot.level} · next milestones: 10, 25, 50, 100.`);
            new Setting(container)
                .setName('Habit streaks')
                .setDesc(`Best current streak ${snapshot.maxStreak} days · full-house streak ${snapshot.fullHouseStreak}/30 days.`);
        }
        new Setting(container)
            .setName('Hydrated')
            .setDesc(`${evidence.waterBonusDates.length}/30 unique days with a positive water XP bonus. Dates are recorded after successful check-ins and synced with plugin data.`);

        (this.plugin.settings.nonNegotiables || []).forEach((reference, index) => {
            const split = reference.lastIndexOf('::');
            const path = split < 0 ? reference : reference.slice(0, split);
            const streak = snapshot?.nonNegotiables[index]?.streak ?? 0;
            new Setting(container)
                .setName(`Non-negotiable: ${path.split('/').pop()}`)
                .setDesc(`${streak} consecutive scheduled days verified. Progress starts when tracking begins; past sub-habit history cannot be reconstructed.`);
        });

        if (vaultProgress) {
            new Setting(container).setName('Daily-note streak')
                .setDesc(`${vaultProgress.dailyNoteStreak}/30 consecutive days.`);
            new Setting(container).setName('Internal links')
                .setDesc(`${vaultProgress.links}/100 links.`);
            new Setting(container).setName('Vault words')
                .setDesc(`${vaultProgress.words.toLocaleString()} / 250,000 words.`);
            new Setting(container).setName('Habit reflections')
                .setDesc(`${vaultProgress.reflectionNotes} verified reflection notes (Scribe: 1, Loremaster: 50).`);
        }

        container.createEl('h3', { text: 'Needs an integration or additional data' });
        [
            ['Phoenix', 'Habit Radar has no streak-restoration or grace-restore action to report.'],
            ['Total Recall', 'Choose a spaced-repetition plugin before backlog-cleared events can be connected.'],
        ].forEach(([name, description]) => {
            new Setting(container).setName(name).setDesc(description);
        });
        container.createEl('p', {
            text: 'Reflection achievements count Markdown notes with habitReflection: true and a habit: [[Habit note]] property. Older notes without these properties are not counted.',
            cls: 'setting-item-description',
        });
    }
}

/* ── Sub-habit editor modals ────────────────────────────────── */
class NoteSuggestModal extends FuzzySuggestModal {
    constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Pick a note…'); }
    getItems() { return this.app.vault.getMarkdownFiles(); }
    getItemText(file) { return file.path; }
    onChooseItem(file) { this.onPick(file); }
}

class CommandSuggestModal extends FuzzySuggestModal {
    constructor(app, onPick) { super(app); this.onPick = onPick; this.setPlaceholder('Pick a command…'); }
    getItems() { return this.app.commands.listCommands(); }
    getItemText(command) { return command.name; }
    onChooseItem(command) { this.onPick(command); }
}

class QuickCheckinModal extends FuzzySuggestModal {
    constructor(app, items, onPick) {
        super(app);
        this.items = items;
        this.onPick = onPick;
        this.setPlaceholder('Check in a sub-habit…');
        this.emptyStateText = 'Nothing left to check in right now.';
    }
    getItems() { return this.items; }
    getItemText(item) { return item.text; }
    onChooseItem(item) { this.onPick(item); }
}

class RevisionScoreModal extends Modal {
    constructor(app, plugin) {
        super(app);
        this.plugin = plugin;
        this.errorRows = [];
    }
    onOpen() {
        this.modalEl.addClass('hr-revision-score-modal');
        this.contentEl.createEl('h2', { text: 'Add revision score' });
        this.contentEl.createEl('p', {
            text: 'Enter the marks scored and the total marks for this revision session.',
            cls: 'setting-item-description',
        });

        const scores = this.contentEl.createEl('div', { cls: 'hr-revision-score-fields' });
        const scoredField = scores.createEl('label', { text: 'Marks scored' });
        this.scoredInput = scoredField.createEl('input', { attr: { type: 'number', min: '0', step: '1', placeholder: 'e.g. 8' } });
        this.scoredInput.setAttribute('aria-label', 'Marks scored');
        const completedField = scores.createEl('label', { text: 'Total marks' });
        this.completedInput = completedField.createEl('input', { attr: { type: 'number', min: '1', step: '1', placeholder: 'e.g. 10' } });
        this.completedInput.setAttribute('aria-label', 'Marks completed');

        this.errorSection = this.contentEl.createEl('section', { cls: 'hr-revision-error-section' });
        this.errorSection.createEl('h3', { text: 'Log mistakes' });
        this.errorSection.createEl('p', {
            text: 'Add the topic, mistake type, and what to remember. You can add multiple entries here.',
            cls: 'setting-item-description',
        });
        const logPathField = this.errorSection.createEl('label', { text: 'Error log path template' });
        this.errorLogPathInput = logPathField.createEl('input', {
            attr: {
                type: 'text',
                value: this.plugin.settings.revisionErrorLogPath,
                placeholder: 'subjects/{subjectName}/error log.md',
            },
        });
        this.errorLogPathInput.setAttribute('aria-label', 'Error log path template');
        this.errorLogPathInput.addEventListener('input', () => this._refreshErrorSuggestions());
        this.errorRowsEl = this.errorSection.createEl('div', { cls: 'hr-revision-error-rows' });
        this.addErrorButton = this.errorSection.createEl('button', { text: 'Add another mistake' });
        this.addErrorButton.setAttribute('type', 'button');
        this.addErrorButton.addEventListener('click', () => this._addErrorRow());

        this.statusEl = this.contentEl.createEl('div', { cls: 'hr-revision-score-status' });
        this.actions = this.contentEl.createEl('div', { cls: 'modal-button-container' });
        this.saveButton = this.actions.createEl('button', { text: 'Save score' });
        this.saveButton.addClass('mod-cta');
        this.saveButton.addEventListener('click', () => this._submit());
        const cancel = this.actions.createEl('button', { text: 'Cancel' });
        cancel.addEventListener('click', () => this.close());

        this.scoredInput.addEventListener('input', () => this._updateErrorVisibility());
        this.completedInput.addEventListener('input', () => this._updateErrorVisibility());
        this._addErrorRow();
        this._updateErrorVisibility();
        this.scoredInput.focus();
    }
    _subjectRoot(path = this.errorLogPathInput.value) {
        const parts = String(path || '').trim().replace(/^\/+/, '').split('/');
        const subjectIndex = parts.findIndex(part => part.includes('{subjectName}'));
        return subjectIndex < 0 ? parts.slice(0, -1).join('/') : parts.slice(0, subjectIndex).join('/');
    }
    _topicsForSubject(subject, path = this.errorLogPathInput.value) {
        const root = this._subjectRoot(path);
        const template = String(path).trim().replace(/^\/+/, '');
        const hasSubjectPlaceholder = template.includes('{subjectName}');
        const subjectFolder = hasSubjectPlaceholder ? [root, subject].filter(Boolean).join('/') : root;
        const folder = `${subjectFolder}/notes`;
        return this.app.vault.getMarkdownFiles()
            .filter(file => file.path.slice(0, file.path.lastIndexOf('/')) === folder)
            .map(file => file.basename)
            .sort((a, b) => a.localeCompare(b));
    }
    _subjectsForPath(path = this.errorLogPathInput.value) {
        const root = this._subjectRoot(path);
        if (!String(path).includes('{subjectName}')) {
            return [root.split('/').pop() || 'General'];
        }
        const prefix = root ? `${root}/` : '';
        return [...new Set(this.app.vault.getMarkdownFiles()
            .filter(file => file.path.startsWith(prefix))
            .map(file => {
                const relative = file.path.slice(prefix.length);
                return relative.includes('/') ? relative.split('/')[0] : '';
            })
            .filter(Boolean))].sort((a, b) => a.localeCompare(b));
    }
    _updateErrorVisibility() {
        const scored = Number(this.scoredInput.value);
        const completed = Number(this.completedInput.value);
        this.errorSection.classList.toggle('is-visible',
            Number.isFinite(scored) && Number.isFinite(completed) && completed > scored);
    }
    _addErrorRow() {
        const rowEl = this.errorRowsEl.createEl('div', { cls: 'hr-revision-error-row' });
        const subject = rowEl.createEl('select', { attr: { 'aria-label': 'Subject' } });
        const otherSubject = rowEl.createEl('input', {
            attr: { type: 'text', placeholder: 'Enter subject folder name' },
        });
        otherSubject.setAttribute('aria-label', 'Custom subject folder');
        otherSubject.addClass('hr-revision-other-subject');
        const topicListId = `hr-revision-topics-${Date.now()}-${this.errorRows.length}`;
        const topicList = rowEl.createEl('datalist', { attr: { id: topicListId } });
        const topic = rowEl.createEl('input', {
            attr: { type: 'text', list: topicListId, placeholder: 'Topic (choose or type)' },
        });
        topic.setAttribute('aria-label', 'Error topic');
        const subjectValue = () => subject.value === '__other__'
            ? otherSubject.value.trim()
            : subject.value;
        const refreshTopics = () => {
            topicList.empty();
            this._topicsForSubject(subjectValue()).forEach(name =>
                topicList.createEl('option', { attr: { value: name } }));
        };
        subject.addEventListener('change', () => {
            otherSubject.classList.toggle('is-visible', subject.value === '__other__');
            refreshTopics();
        });
        otherSubject.addEventListener('input', refreshTopics);
        const type = rowEl.createEl('select', { attr: { 'aria-label': 'Mistake type' } });
        [
            ['knowledge', 'Knowledge'],
            ['wrong term', 'Wrong term'],
            ['method error', 'Method error'],
            ['misread', 'Misread'],
            ['timing', 'Timing'],
        ].forEach(([value, label]) => type.createEl('option', { attr: { value }, text: label }));
        const fix = rowEl.createEl('textarea', { attr: { rows: '2', placeholder: 'What did you get wrong, and what is the correction?' } });
        fix.setAttribute('aria-label', 'Mistake and correction');
        const remove = rowEl.createEl('button', { text: 'Remove' });
        remove.setAttribute('type', 'button');
        remove.addEventListener('click', () => {
            if (this.errorRows.length <= 1) return;
            this.errorRows = this.errorRows.filter(row => row.element !== rowEl);
            rowEl.remove();
        });
        this.errorRows.push({ element: rowEl, subject, otherSubject, subjectValue, topic, topicList, type, fix });
        this._refreshSubjectOptions(this.errorRows[this.errorRows.length - 1]);
    }
    _refreshSubjectOptions(row) {
        const current = row.subject.value;
        row.subject.empty();
        row.subject.createEl('option', { attr: { value: '' }, text: 'Choose subject' });
        const subjects = this._subjectsForPath();
        subjects.forEach(subject => row.subject.createEl('option', { attr: { value: subject }, text: subject }));
        row.subject.createEl('option', { attr: { value: '__other__' }, text: 'Other…' });
        if (subjects.includes(current)) row.subject.value = current;
        else if (current && current !== '__other__') {
            row.subject.value = '__other__';
            row.otherSubject.value = current;
        }
        row.otherSubject.classList.toggle('is-visible', row.subject.value === '__other__');
        this._refreshTopics(row);
    }
    _refreshTopics(row) {
        row.topicList.empty();
        this._topicsForSubject(row.subjectValue()).forEach(topic =>
            row.topicList.createEl('option', { attr: { value: topic } }));
    }
    _refreshErrorSuggestions() {
        this.errorRows.forEach(row => this._refreshSubjectOptions(row));
    }
    _readErrors() {
        return this.errorRows.map(row => ({
            subject: row.subjectValue(),
            topic: row.topic.value.trim(),
            type: row.type.value,
            fix: row.fix.value.trim(),
        }));
    }
    async _submit() {
        const scored = Number(this.scoredInput.value);
        const completed = Number(this.completedInput.value);
        if (!Number.isSafeInteger(scored) || scored < 0
            || !Number.isSafeInteger(completed) || completed <= 0) {
            this.statusEl.setText('Enter whole-number marks; completed marks must be greater than zero.');
            return;
        }
        if (scored > completed) {
            this.statusEl.setText('Marks scored cannot exceed marks completed.');
            return;
        }
        const errors = scored < completed ? this._readErrors() : [];
        if (scored < completed && (!errors.length || errors.some(error => !error.subject || !error.topic || !error.fix))) {
            this.statusEl.setText('For an incomplete score, complete the subject, topic, and mistake/correction for each error entry.');
            this.errorSection.addClass('is-visible');
            return;
        }
        this.actions.querySelectorAll('button').forEach(button => { button.disabled = true; });
        this.statusEl.setText(this.errorsSaved ? 'Saving score…' : 'Saving error log and score…');
        let result;
        try {
            result = await this.plugin._saveRevisionScore({
                scored, completed, errors, errorLogPath: this.errorLogPathInput.value,
                skipScore: Boolean(this.scoreSaved),
                skipErrors: Boolean(this.errorsSaved),
            });
        } catch (error) {
            console.error('[HabitRadar] unable to save revision score:', error);
            this.statusEl.setText('Could not save the revision score. Check the console for details.');
            this.actions.querySelectorAll('button').forEach(button => { button.disabled = false; });
            return;
        }
        if (result.scoreSaved) this.scoreSaved = true;
        if (result.errorsSaved) {
            this.errorsSaved = true;
            this.scoredInput.disabled = true;
            this.completedInput.disabled = true;
            this.errorSection.querySelectorAll('input, select, textarea, button')
                .forEach(element => { element.disabled = true; });
        }
        if (result.scoreSaved) {
            this.scoredInput.disabled = true;
            this.completedInput.disabled = true;
        }
        if (result.errorsSaved && result.scoreSaved) this.close();
        else {
            this.statusEl.setText(result.errorsSaved
                ? 'Errors are saved, but the score was not. Retry to save the score without duplicating log entries.'
                : 'Neither the score nor its errors were fully saved. Correct the issue and retry.');
            this.saveButton.textContent = result.errorsSaved ? 'Retry score' : 'Retry save';
            this.actions.querySelectorAll('button').forEach(button => { button.disabled = false; });
        }
    }
}

// Edit each habit in its own collapsible section.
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
        this.sectionsEl.createEl('p', { text: 'Loading sub-habits…' });
        this.saveStatus = this.contentEl.createEl('div', { cls: 'habit-subedit-page-status', text: 'Loading sub-habits…' });
        this.loadSections().catch(error => {
            console.error('[HabitRadar] unable to load sub-habit editor:', error);
            this.sectionsEl.empty();
            this.sectionsEl.createEl('p', { text: 'Could not load sub-habits. Check the console for details.' });
            this.saveStatus.setText('Could not load sub-habits');
            new Notice('Habit Radar: could not load sub-habits.');
        });
    }
    onClose() {
        this.editors?.forEach(editor => {
            clearTimeout(editor._autosaveTimer);
            if (editor._dirty && editor.rows.some(row => validateSlotTime(row.time) !== null || !row.days.length)) {
                new Notice(`Habit Radar: fix invalid times and select at least one day before closing ${editor.file.basename}.`);
                return;
            }
            if (editor._dirty) editor.save().catch(error => {
                console.error('[HabitRadar] unable to save sub-habits on close:', error);
                new Notice(`Habit Radar: could not save sub-habits for ${editor.file.basename}.`);
            });
        });
        if (this.plugin._activeSubHabitEditor === this) this.plugin._activeSubHabitEditor = null;
        this.contentEl.empty();
    }
    async loadSections() {
        const chainOptions = await this.plugin.listAllSubHabits();
        const frontmatters = await Promise.all(this.files.map(async file => {
            const fm = { ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
            await ensureHabitFormat(this.app, file, fm, file.basename, this.plugin.habitBackups);
            return fm;
        }));
        this.sectionsEl.empty();
        this.editors = [];
        this._saveStates = new Map();
        this.files.forEach((file, index) => this._buildSection(file, true, chainOptions, frontmatters[index]));
        this.updateSaveStatus();
    }
    setSaveState(file, state) {
        this._saveStates.set(file.path, state);
        this.updateSaveStatus();
    }
    updateSaveStatus() {
        if (!this.saveStatus) return;
        const states = [...(this._saveStates?.values() || [])];
        let text = 'All changes saved';
        if (states.includes('invalid')) text = 'Choose at least one day and fix invalid times';
        else if (states.includes('error')) text = 'Some changes could not be saved';
        else if (states.includes('saving')) text = 'Saving changes…';
        else if (states.includes('pending')) text = 'Unsaved changes…';
        this.saveStatus.setText(text);
    }
    _buildSection(file, openByDefault, chainOptions, fm) {
        const title = fm.title || file.basename;

        const details = this.sectionsEl.createEl('details', { cls: 'habit-subedit-section' });
        if (openByDefault) details.setAttribute('open', '');
        details.createEl('summary', { text: `${fm.icon || '❓'} ${title}` });
        const body = details.createEl('div', { cls: 'habit-subedit-section-body' });

        const editor = new SubHabitEditor(this.app, this.plugin, file, body, () => this.onSaved?.(), chainOptions, fm, state => this.setSaveState(file, state));
        this.editors.push(editor);
        editor.mount();
    }
}

// Reusable sub-habit row editor.
class SubHabitEditor {
    constructor(app, plugin, file, containerEl, onSaved, chainOptions = [], frontmatter = null, onSaveState = () => {}) {
        this.app = app;
        this.plugin = plugin;
        this.file = file;
        this.containerEl = containerEl;
        this.onSaved = onSaved;
        this.chainOptions = chainOptions;
        this.frontmatter = frontmatter;
        this.onSaveState = onSaveState;
    }

    mount() {
        const fm = this.frontmatter ?? { ...(this.app.metadataCache.getFileCache(this.file)?.frontmatter ?? {}) };
        const { slots } = parseSlots(fm, hrNow().format(DATE_FMT), true);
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
                dependsOn: s.dependsOn || '',
                days: normalizeSlotDays(s.days),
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
                days: [...WEEK_DAYS],
                actionType: 'none',
                actionValue: '',
                dependsOn: '',
            });
            this.render();
            this.queueAutosave();
        };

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
        el.ondrop = e => {
            e.preventDefault();
            el.removeClass('drag-over');
            this._moveRow(this._dragFrom, i);
            this.queueAutosave();
        };

        const top = el.createEl('div', { cls: 'habit-subedit-main' });
        const name = top.createEl('input', { cls: 'habit-subedit-name', attr: { type: 'text', placeholder: 'name (optional)' } });
        name.value = row.name;
        name.oninput = () => { row.name = name.value; };

        const time = top.createEl('input', { cls: 'habit-subedit-time', attr: { type: 'text', placeholder: 'any / chain / 07:30 / 07:00-08:00' } });
        time.value = row.time;

        const del = top.createEl('button', { cls: 'habit-subedit-del', text: '✕' });
        del.disabled = this.rows.length <= 1; // keep at least one sub-habit
        del.onclick = () => { if (this.rows.length > 1) { this.rows.splice(i, 1); this.render(); this.queueAutosave(); } };

        const err = el.createEl('div', { cls: 'habit-subedit-err' });
        time.oninput = () => {
            row.time = time.value;
            const msg = validateSlotTime(time.value);
            err.setText(msg || '');
            time.toggleClass('habit-subedit-invalid', !!msg);
            chainRow.style.display = time.value.trim().toLowerCase() === 'chain' ? '' : 'none';
            this.refreshValidity();
            this.queueAutosave();
        };
        const options = el.createEl('details', { cls: 'habit-subedit-extra' });
        options.createEl('summary', { text: 'Schedule, actions and chain' });
        const days = options.createEl('div', { cls: 'habit-subedit-days' });
        const dayInputs = [];
        WEEK_DAYS.forEach(day => {
            const label = days.createEl('label', { cls: 'habit-subedit-day' });
            const checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
            checkbox.checked = row.days.includes(day);
            checkbox.setAttribute('aria-label', WEEK_DAY_LABELS[day]);
            label.createEl('span', { text: WEEK_DAY_LABELS[day] });
            dayInputs.push(checkbox);
            checkbox.onchange = () => {
                row.days = WEEK_DAYS.filter((_, index) => dayInputs[index].checked);
                this.refreshValidity();
                this.queueAutosave();
            };
        });
        const chainRow = options.createEl('div', { cls: 'habit-subedit-chain' });
        chainRow.createEl('span', { text: 'Chain after' });
        const dependency = chainRow.createEl('select');
        const noDependency = dependency.createEl('option', { text: 'No other habit' });
        noDependency.value = '';
        this.chainOptions
            .filter(option => option.file.path !== this.file.path)
            .forEach(option => {
                const choice = dependency.createEl('option', {
                    text: `${option.icon} ${option.habit} · ${option.name} (${option.daysLabel})`,
                });
                choice.value = option.key;
            });
        if (row.dependsOn && !this.chainOptions.some(option => option.key === row.dependsOn)) {
            const missing = dependency.createEl('option', { text: `Missing prerequisite: ${row.dependsOn}` });
            missing.value = row.dependsOn;
        }
        dependency.value = row.dependsOn || '';
        dependency.onchange = () => { row.dependsOn = dependency.value; this.queueAutosave(); };
        chainRow.style.display = row.time.trim().toLowerCase() === 'chain' ? '' : 'none';

        // Click-action: open a URL, an internal note, or run a command.
        const actRow = options.createEl('div', { cls: 'habit-subedit-action' });
        const sel = actRow.createEl('select');
        [['none','No action'],['url','Website'],['note','Note'],['cmd','Command']].forEach(([v, t]) => {
            const o = sel.createEl('option', { text: t }); o.value = v;
        });
        sel.value = row.actionType || 'none';

        const val = actRow.createEl('input', { cls: 'habit-subedit-actval', attr: { type: 'text' } });
        val.value = row.actionValue || '';
        val.oninput = () => { row.actionValue = val.value; this.queueAutosave(); };

        const pick = actRow.createEl('button', { text: 'Pick…' });
        pick.onclick = () => {
            if (row.actionType === 'note') {
                new NoteSuggestModal(this.app, f => {
                    row.actionValue = f.path.replace(/\.md$/i, '');
                    val.value = row.actionValue;
                    this.queueAutosave();
                }).open();
            } else if (row.actionType === 'cmd') {
                new CommandSuggestModal(this.app, c => {
                    row.actionValue = c.id;
                    val.value = c.id;
                    this.queueAutosave();
                }).open();
            }
        };

        const syncAction = () => {
            row.actionType = sel.value;
            val.disabled = sel.value === 'none';
            val.placeholder = sel.value === 'url' ? 'https://…' : sel.value === 'note' ? 'Note name' : sel.value === 'cmd' ? 'command-id' : '';
            pick.style.display = (sel.value === 'note' || sel.value === 'cmd') ? '' : 'none';
        };
        name.oninput = () => { row.name = name.value; this.queueAutosave(); };
        sel.onchange = () => { syncAction(); this.queueAutosave(); };
        syncAction();
    }

    _moveRow(from, to) {
        if (from == null || from === to || from < 0 || to < 0) return;
        const [moved] = this.rows.splice(from, 1);
        this.rows.splice(to, 0, moved);
        this.render();
    }

    refreshValidity() {
        const invalid = this.rows.some(r => validateSlotTime(r.time) !== null)
            || this.rows.some(row => !row.days.length);
        this.onSaveState(invalid ? 'invalid' : this._dirty ? 'pending' : 'saved');
    }

    queueAutosave() {
        this._dirty = true;
        if (this.rows.some(row => validateSlotTime(row.time) !== null || !row.days.length)) {
            this.onSaveState('invalid');
            return;
        }
        clearTimeout(this._autosaveTimer);
        this.onSaveState('pending');
        this._autosaveTimer = window.setTimeout(() => {
            this.save().catch(error => {
                console.error('[HabitRadar] unable to autosave sub-habits:', error);
                this.onSaveState('error');
                new Notice(`Habit Radar: could not autosave sub-habits for ${this.file.basename}.`);
            });
        }, 500);
    }

    async save() {
        if (this.rows.some(r => validateSlotTime(r.time) !== null || !r.days.length)) {
            this.onSaveState('invalid');
            return false;
        }
        if (!this._dirty) return true;
        clearTimeout(this._autosaveTimer);
        if (this._saving) {
            this._saveAgain = true;
            return this._saving;
        }
        this.onSaveState('saving');
        this._dirty = false;
        this._saving = this.plugin.saveSubHabits(
            this.file, this.rows, this.oldSlots, this.oldSlotsDone, this.oldTimesTodayDate)
            .then(ok => {
                if (!ok) {
                    this._dirty = true;
                    this.onSaveState('error');
                    new Notice(`Habit Radar: could not save sub-habits for ${this.file.basename}.`);
                    return false;
                }
                this.onSaveState('saved');
                this.onSaved?.();
                return true;
            })
            .finally(() => {
                this._saving = null;
                if (this._saveAgain) {
                    this._saveAgain = false;
                    this.queueAutosave();
                }
            });
        return this._saving;
    }
}

/* ═══════════════════════════════════════════════════════════════
   PLUGIN
═══════════════════════════════════════════════════════════════ */
class HabitRadarPlugin extends Plugin {
    async onload() {
        this.metadataReady = new Promise(resolve => this.app.workspace.onLayoutReady(resolve));
        await this.loadSettings();

        try {
            this.achievements = new Achievements(this);
            await this.achievements.load();
            // first run only: mark already-satisfied achievements as unlocked WITHOUT the toast avalanche
            this.app.workspace.onLayoutReady(() => {
                const achievements = this.achievements;
                if (!achievements || achievements.isUnlocked('first-light')) return;
                this.buildAchievementSnapshot().then(snapshot => {
                    if (snapshot.totalChecks > 0 || snapshot.hasHistoricalCompletion) {
                        return achievements.backfill(snapshot);
                    }
                }).catch(error => {
                    console.error('[HabitRadar] achievement backfill failed:', error);
                    new Notice('Habit Radar: could not initialize achievement progress. See the developer console for details.');
                });
            });
        } catch (error) {
            console.error('[HabitRadar] achievement system failed to initialize:', error);
            try {
                this.achievements?.unload();
            } catch (cleanupError) {
                console.error('[HabitRadar] achievement cleanup failed:', cleanupError);
            }
            this.achievements = null;
            new Notice('Habit Radar: achievements could not load; the dashboard is still available. See the developer console for details.');
        }

        this.registerView(VIEW_TYPE_DASHBOARD, leaf => new HabitDashboardView(leaf, this));
        this.registerView(VIEW_TYPE_PROGRESS, leaf => new HabitProgressView(leaf, this));
        this.statusBarItem = this.addStatusBarItem();
        this.statusBarItem.addClass('habit-radar-status-bar');
        this.statusBarItem.setText('Habit Radar …');
        this.statusBarItem.addClass('mod-clickable');
        this.registerDomEvent(this.statusBarItem, 'click', () => this._openDashboard());
        this.app.workspace.onLayoutReady(() => {
            this._refreshDashboards();
            this._refreshStatusBar();
            if (this.settings.openDashboardOnStartup) {
                this._openDashboard().catch(error => console.error('[HabitRadar] could not open dashboard on startup:', error));
            }
        });
        this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
            if (leaf?.view instanceof HabitDashboardView) {
                leaf.view.requestRender();
            } else if (leaf?.view instanceof HabitProgressView) {
                leaf.view.refresh();
            }
        }));
        this.registerEvent(this.app.workspace.on('habit-radar:streak-restored', eventId => {
            this.reportStreakRestored(eventId).catch(error => {
                console.error('[HabitRadar] could not record streak restoration event:', error);
                new Notice('Habit Radar: could not record the streak restoration achievement.');
            });
        }));
        this.registerEvent(this.app.workspace.on('habit-radar:srs-backlog-cleared', (previousCount, remainingCount, eventId) => {
            this.reportSrsBacklogCleared(previousCount, remainingCount, eventId).catch(error => {
                console.error('[HabitRadar] could not record SRS backlog event:', error);
                new Notice('Habit Radar: could not record the SRS achievement.');
            });
        }));
        const isHabitPath = path => {
            const folder = this.settings.habitFolder.replace(/\/+$/, '');
            return path === folder || path.startsWith(`${folder}/`);
        };
        const refreshChangedHabit = file => {
            if (!file?.path || !isHabitPath(file.path)) return;
            this._queueRefresh();
        };
        this.registerEvent(this.app.vault.on('modify', refreshChangedHabit));
        this.registerEvent(this.app.vault.on('create', refreshChangedHabit));
        this.registerEvent(this.app.vault.on('delete', refreshChangedHabit));
        this.registerEvent(this.app.metadataCache.on('changed', file => refreshChangedHabit(file)));
        this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
            if (!isHabitPath(file.path) && !isHabitPath(oldPath)) return;
            this._queueRefresh();
            this._migrateCrossHabitChainReferences(oldPath, file.path).catch(error => {
                console.error('[HabitRadar] unable to update cross-habit chains after rename:', error);
                new Notice('Habit Radar: could not update cross-habit chain links after rename.');
            });
        }));
        this.registerInterval(window.setInterval(() => {
            this._refreshDashboards();
            this._refreshProgressViews();
            this._refreshStatusBar();
            this._refreshCooldownSettingLocks();
        }, 60000));
        this.registerInterval(window.setInterval(() => {
            this._runDailyPython().catch(error => console.error('[HabitRadar] daily Python script check failed:', error));
        }, 60000));
        this.settingsTab = new HabitRadarSettingTab(this.app, this);
        this.addSettingTab(this.settingsTab);
        this.addRibbonIcon('layout-dashboard', 'Open Habit Dashboard', () => this._openDashboard());
        this.addCommand({
            id: 'open-habit-dashboard',
            name: 'Open Habit Dashboard',
            callback: () => this._openDashboard(),
        });
        this.addCommand({
            id: 'open-habit-progress',
            name: 'Open Statistics and Achievement Progress',
            callback: () => this._openProgress(),
        });
        this.addCommand({
            id: 'toggle-flex-mode',
            name: 'Toggle Flex Mode',
            callback: async () => {
                const previous = this.settings.flexModeActive;
                this.settings.flexModeActive = !previous;
                try {
                    await this.saveSettings();
                    this._refreshDashboards();
                    new Notice(`Habit Radar: Flex Mode ${this.settings.flexModeActive ? 'activated' : 'deactivated'}.`);
                } catch (error) {
                    this.settings.flexModeActive = previous;
                    console.error('[HabitRadar] unable to toggle Flex Mode:', error);
                    new Notice('Habit Radar: could not update Flex Mode. See the developer console.');
                }
            },
        });
        this.addCommand({
            id: 'edit-sub-habits-all',
            name: 'Edit sub-habits (all habits)',
            callback: () => this._editSubHabits(),
        });
        this.addCommand({
            id: 'quick-check-in',
            name: 'Check in habit…',
            callback: () => this._openQuickCheckin(),
        });
        this.addCommand({
            id: 'add-water',
            name: 'Add water',
            callback: () => this._addWater(),
        });
        this.addCommand({
            id: 'add-revision-score',
            name: 'Add revision score',
            callback: () => this._openRevisionScoreModal(),
        });
        this.registerObsidianProtocolHandler('habit-radar', async params => {
            if (!params.habit) {
                new Notice('Habit Radar: protocol URL requires a habit parameter.');
                return;
            }
            await this.checkinSubHabit(params.habit, params.sub);
            if (params.open === '1') await this._openDashboard();
        });
        this._setupNonNegotiables();
        this._setupNudges();
        this._runDailyPython().catch(error => console.error('[HabitRadar] daily Python script check failed:', error));
    }

    onunload() {
        window.clearTimeout(this._refreshTimer);
        this.achievements?.unload();
        this.statusBarItem?.remove();
        this.app.workspace.detachLeavesOfType(VIEW_TYPE_DASHBOARD);
        this.app.workspace.detachLeavesOfType(VIEW_TYPE_PROGRESS);
    }

    async loadSettings() {
        const raw = (await this.loadData()) ?? {};
        // Old data.json was the settings object directly; detect that flat shape.
        const isLegacyFlat = raw.settings === undefined && raw.backups === undefined;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, isLegacyFlat ? raw : (raw.settings ?? {}));
        if (this.settings.revisionErrorLogPath === 'subjects/physics/error log.md') {
            this.settings.revisionErrorLogPath = DEFAULT_SETTINGS.revisionErrorLogPath;
        }
        delete this.settings.tzOffset;
        delete this.settings.flexStart;
        delete this.settings.flexEnd;
        delete this.settings.showSubHabitTimeline;
        delete this.settings.revisionScoredIncrement;
        delete this.settings.revisionCompletedIncrement;
        this.settings.flexModeActive = this.settings.flexModeActive === true;
        this.settings.nonNegotiables = [...new Set(
            (Array.isArray(this.settings.nonNegotiables) ? this.settings.nonNegotiables : [])
                .filter(value => typeof value === 'string' && value)
        )].slice(0, 3);
        this.habitBackups = raw.backups ?? {};
        this.runState = raw.srState ?? raw.runState ?? {};
        if (!this.runState.achievementEvidence
            || typeof this.runState.achievementEvidence !== 'object'
            || Array.isArray(this.runState.achievementEvidence)) {
            this.runState.achievementEvidence = { waterBonusDates: [], nonNegotiableDates: {} };
        }
        const evidence = this.runState.achievementEvidence;
        evidence.waterBonusDates = this._normalizeAchievementDates(evidence.waterBonusDates);
        if (!evidence.nonNegotiableDates
            || typeof evidence.nonNegotiableDates !== 'object'
            || Array.isArray(evidence.nonNegotiableDates)) {
            evidence.nonNegotiableDates = {};
        }
        Object.entries(evidence.nonNegotiableDates).forEach(([key, dates]) => {
            evidence.nonNegotiableDates[key] = this._normalizeAchievementDates(dates);
        });
        let evidenceNeedsSave = this._syncAchievementSelection(this.settings.nonNegotiables);
        for (const key of ['streakRestored', 'srBacklogCleared']) {
            const eventId = evidence[`${key}EventId`];
            if (evidence[key] !== true || typeof eventId !== 'string' || !eventId.trim()) {
                evidenceNeedsSave ||= evidence[key] !== undefined || eventId !== undefined;
                delete evidence[key];
                delete evidence[`${key}EventId`];
            }
        }
        if (evidenceNeedsSave) await this._saveAll();
    }
    async _saveAll() {
        const previous = this._dataWriteQueue;
        const save = () => this.saveData({
            settings: this.settings,
            backups: this.habitBackups,
            runState: this.runState,
        });
        this._dataWriteQueue = previous ? previous.catch(() => {}).then(save) : save();
        await this._dataWriteQueue;
    }
    _syncAchievementSelection(selection) {
        const evidence = this.runState.achievementEvidence;
        const selected = [...new Set(selection.filter(value => typeof value === 'string' && value))].sort();
        const prior = Array.isArray(evidence.selectedNonNegotiables)
            ? [...new Set(evidence.selectedNonNegotiables.filter(value => typeof value === 'string'))].sort()
            : null;
        let changed = false;
        if (prior && JSON.stringify(prior) !== JSON.stringify(selected)) {
            const active = new Set(selected);
            for (const key of Object.keys(evidence.nonNegotiableDates)) {
                if (!active.has(key)) {
                    delete evidence.nonNegotiableDates[key];
                    changed = true;
                }
            }
        }
        if (JSON.stringify(prior) !== JSON.stringify(selected)) changed = true;
        evidence.selectedNonNegotiables = selected;
        return changed;
    }
    async saveSettings() {
        this._syncAchievementSelection(this.settings.nonNegotiables || []);
        await this._saveAll();
    }

    async saveHabitBackup(path, snapshot) {
        this.habitBackups[path] = { ...snapshot, updatedAt: Date.now() };
        await this._saveAll();
    }

    async _runDailyPython(force = false) {
        const scriptSetting = String(this.settings.pythonScriptPath || '').trim();
        if (!scriptSetting) {
            if (force) new Notice('Habit Radar: set a Daily Python script path first.');
            return;
        }
        if (!Platform.isDesktopApp) {
            if (force) new Notice('Habit Radar: Python scripts are only available in the desktop app.');
            return;
        }

        const today = hrNow().format(DATE_FMT);
        if (!force && this.runState.pythonRunDate === today) return;
        const recordAttempt = async () => {
            if (force) return;
            this.runState.pythonRunDate = today;
            await this._saveAll();
        };

        let childProcess;
        let pathModule;
        let fs;
        try {
            childProcess = require('child_process');
            pathModule = require('path');
            fs = require('fs');
        } catch (error) {
            console.error('[HabitRadar] cannot load desktop process support:', error);
            await recordAttempt();
            new Notice('Habit Radar: Python scripts are only available in the desktop app.');
            return;
        }

        const vaultPath = this.app.vault.adapter.getBasePath();
        const scriptPath = pathModule.isAbsolute(scriptSetting)
            ? pathModule.resolve(scriptSetting)
            : pathModule.resolve(vaultPath, scriptSetting);
        let stat;
        try {
            stat = fs.statSync(scriptPath);
        } catch (error) {
            console.error(`[HabitRadar] Python script not found: ${scriptPath}`, error);
            await recordAttempt();
            new Notice(`Habit Radar: Python script not found: ${scriptSetting}`);
            return;
        }
        if (!stat.isFile() || !scriptPath.toLowerCase().endsWith('.py')) {
            await recordAttempt();
            new Notice('Habit Radar: choose an existing .py file.');
            return;
        }

        await recordAttempt();
        const executable = String(this.settings.pythonExecutable || '').trim() || 'python3';
        childProcess.execFile(executable, [scriptPath], {
            cwd: vaultPath,
            timeout: 120000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            if (error) {
                console.error('[HabitRadar] daily Python script failed:', error, stderr);
                new Notice('Habit Radar: daily Python script failed. See the developer console for details.');
                return;
            }
            if (stdout.trim()) console.info('[HabitRadar] daily Python script output:', stdout.trim());
            new Notice('Habit Radar: daily Python script completed.');
        });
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

    _normalizeAchievementDates(dates) {
        if (!Array.isArray(dates)) return [];
        return [...new Set(dates.filter(date => typeof date === 'string'
            && moment(date, DATE_FMT, true).isValid()))].sort();
    }

    async _recordAchievementEvidence(habit, liveState, reward) {
        const evidence = this.runState.achievementEvidence;
        const previousWaterDates = [...evidence.waterBonusDates];
        const previousNonNegotiableDates = Object.fromEntries(
            Object.entries(evidence.nonNegotiableDates).map(([key, dates]) => [key, [...dates]]),
        );
        const addDate = dates => this._normalizeAchievementDates([...dates, habit.todayKey]);
        let changed = false;
        if (reward.waterBonus > 0) {
            const dates = addDate(evidence.waterBonusDates);
            changed ||= dates.length !== evidence.waterBonusDates.length;
            evidence.waterBonusDates = dates;
        }
        habit.slots.forEach((slot, index) => {
            if (!liveState.slotsDoneToday.includes(slotKey(slot, index))) return;
            const selected = (this.settings.nonNegotiables || []).some(reference => {
                const split = reference.lastIndexOf('::');
                return split >= 0 && reference.slice(0, split) === habit.file.path
                    && [slot.id, String(slot.origin ?? index)].includes(reference.slice(split + 2));
            });
            if (!selected) return;
            const key = `${habit.file.path}::${slot.id}`;
            const existing = evidence.nonNegotiableDates[key] || [];
            const dates = addDate(existing);
            changed ||= dates.length !== existing.length;
            evidence.nonNegotiableDates[key] = dates;
        });
        if (!changed) return;
        try {
            await this._saveAll();
        } catch (error) {
            evidence.waterBonusDates = previousWaterDates;
            evidence.nonNegotiableDates = previousNonNegotiableDates;
            console.error('[HabitRadar] unable to sync achievement evidence:', error);
            new Notice('Habit Radar: check-in saved, but achievement progress could not sync.');
        }
    }

    async _recordAchievementSignal(signal, eventId) {
        if (!['streakRestored', 'srBacklogCleared'].includes(signal)) {
            throw new TypeError(`Unsupported achievement signal: ${signal}`);
        }
        const id = String(eventId ?? '').trim();
        if (!id) throw new TypeError('Achievement integration events require a stable event ID.');
        const evidence = this.runState.achievementEvidence;
        if (evidence[signal] === true) return false;
        evidence[signal] = true;
        evidence[`${signal}EventId`] = id;
        try {
            await this._saveAll();
        } catch (error) {
            delete evidence[signal];
            delete evidence[`${signal}EventId`];
            throw error;
        }
        await this._evaluateAchievements();
        return true;
    }

    async reportStreakRestored(eventId) {
        return this._recordAchievementSignal('streakRestored', eventId);
    }

    async reportSrsBacklogCleared(previousCount, remainingCount, eventId) {
        if (!Number.isInteger(previousCount) || previousCount < 1
            || !Number.isInteger(remainingCount) || remainingCount !== 0) {
            return false;
        }
        return this._recordAchievementSignal('srBacklogCleared', eventId);
    }

    _scheduledStreak(dates, scheduledDays, todayKey) {
        const completed = new Set(dates);
        if (!scheduledDays.length) return 0;
        const today = moment(todayKey, DATE_FMT, true).startOf('day');
        let cursor = today.clone();
        if (scheduledDays.includes(today.day()) && !completed.has(todayKey)) {
            const [hour, minute] = this.settings.cooldownStart.split(':').map(Number);
            const deadline = today.clone().add(hour, 'hours').add(minute, 'minutes').add(1, 'hour');
            if (hrNow().isSameOrAfter(deadline)) return 0;
            cursor.subtract(1, 'day');
        } else if (!scheduledDays.includes(today.day())) {
            cursor.subtract(1, 'day');
        }
        let streak = 0;
        for (let checked = 0; checked < NON_NEG_STREAK_LOOKBACK_DAYS; checked++, cursor.subtract(1, 'day')) {
            if (!scheduledDays.includes(cursor.day())) continue;
            if (!completed.has(cursor.format(DATE_FMT))) break;
            streak++;
        }
        return streak;
    }

    async buildAchievementSnapshot() {
        await this.metadataReady;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        const overallStreak = calcOverallData(habits).streak;
        const nonNegotiables = (this.settings.nonNegotiables || []).flatMap(entry => {
            const separator = entry.lastIndexOf('::');
            if (separator < 0) return [{ streak: 0 }];
            const habit = habits.find(item => item.file.path === entry.slice(0, separator));
            if (!habit) return [{ streak: 0 }];
            const slotReference = entry.slice(separator + 2);
            const slots = parseSlots(
                this.app.metadataCache.getFileCache(habit.file)?.frontmatter ?? {},
                habit.todayKey,
                true,
            ).slots;
            const slotIndex = /^\d+$/.test(slotReference)
                ? Number(slotReference)
                : slots.findIndex(slot => slot.id === slotReference);
            const slot = slots[slotIndex];
            if (!slot) return [{ streak: 0 }];
            const scheduledDays = habit.activeDays.filter(day => slot.days.includes(day));
            const dates = this.runState.achievementEvidence.nonNegotiableDates[
                `${habit.file.path}::${slot.id}`
                ] || [];
            return [{
                streak: this._scheduledStreak(dates, scheduledDays, habit.todayKey),
            }];
        });

        const today = hrNow();
        const monthEnd = today.clone().endOf('month');
        let perfectMonth = today.isSame(monthEnd, 'day');
        let scheduledDays = 0;
        if (perfectMonth) {
            const monthStart = today.clone().startOf('month');
            for (let day = monthStart; day.isSameOrBefore(today, 'day'); day.add(1, 'day')) {
                for (const habit of habits) {
                    if (!habit.activeDays.includes(day.day())) continue;
                    scheduledDays++;
                    if (!habit.instanceSet.has(day.format(DATE_FMT))) perfectMonth = false;
                }
            }
            perfectMonth = perfectMonth && scheduledDays > 0;
        }

        return {
            level: calcOverallLevel(habits).level,
            totalChecks: habits.reduce((total, habit) => total + habit.verifiedChecks, 0),
            hasHistoricalCompletion: habits.some(habit => habit.totalCompletions > 0),
            maxStreak: Math.max(0, ...habits.map(habit => habit.streak)),
            maxNonNegStreak: Math.max(0, ...nonNegotiables.map(item => item.streak)),
            fullHouseStreak: overallStreak,
            perfectMonth,
            waterBonusDays: this.runState.achievementEvidence.waterBonusDates.length,
            streakRestored: this.runState.achievementEvidence.streakRestored === true,
            srBacklogCleared: this.runState.achievementEvidence.srBacklogCleared === true,
            habits: habits.map(habit => ({ name: habit.label, streak: habit.streak })),
            nonNegotiables,
        };
    }

    async _evaluateAchievements() {
        if (!this.achievements) return;
        try {
            const snapshot = await this.buildAchievementSnapshot();
            await this.achievements.evaluate(snapshot);
            this._refreshProgressViews();
        } catch (error) {
            console.error('[HabitRadar] achievement evaluation failed:', error);
            new Notice('Habit Radar: could not evaluate achievements. See the developer console for details.');
        }
    }

    async _openDashboard() {
        await this.metadataReady;
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)[0];
        if (!leaf) {
            leaf = workspace.getLeftLeaf(false);
            await leaf.setViewState({ type: VIEW_TYPE_DASHBOARD, active: true });
        }
        workspace.revealLeaf(leaf);
        const view = leaf.view;
        if (view instanceof HabitDashboardView) await view._render();
    }

    async _openProgress() {
        await this.metadataReady;
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_PROGRESS)[0];
        if (!leaf) {
            leaf = workspace.getLeaf(true);
            await leaf.setViewState({ type: VIEW_TYPE_PROGRESS, active: true });
        }
        workspace.revealLeaf(leaf);
        if (leaf.view instanceof HabitProgressView) await leaf.view._render();
    }

    // Re-render every open dashboard (e.g. after a headless widget check-in).
    _refreshDashboards(force = false) {
        this._refreshCooldownSettingLocks();
        this._refreshStatusBar();
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)) {
            if (leaf.view instanceof HabitDashboardView) {
                leaf.view.requestRender(force);
            }
        }
    }

    _updateCooldownPause(habits) {
        _cooldownPaused = detectSlump(habits);
        if (this.settings.pauseCooldownInSlump === false) return;
        if (Boolean(this.runState.cooldownPaused) === _cooldownPaused) return;
        this.runState.cooldownPaused = _cooldownPaused;
        this._saveAll().catch(error => console.error('[HabitRadar] could not save cooldown pause state:', error));
        new Notice(_cooldownPaused
            ? 'Habit Radar: evening cooldown paused. No full day in over a week, so check-ins stay open tonight. Complete every scheduled habit in a day to bring cooldown back.'
            : 'Habit Radar: full day completed. Evening cooldown is back on.', 10000);
        this._refreshCooldownSettingLocks();
    }

    _queueRefresh() {
        window.clearTimeout(this._refreshTimer);
        this._refreshTimer = window.setTimeout(() => {
            this._refreshDashboards();
            this._refreshProgressViews();
        }, 250);
    }

    _refreshProgressViews() {
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_PROGRESS)) {
            if (leaf.view instanceof HabitProgressView) leaf.view.refresh();
        }
    }

    _refreshCooldownSettingLocks() {
        const locked = isInCooldown(this.settings);
        this.settingsTab?.cooldownTimeInputs?.forEach(input => {
            input.disabled = locked;
            input.setAttribute('aria-disabled', String(locked));
        });
    }

    async _refreshStatusBar() {
        if (!this.statusBarItem) return;
        if (this._statusBarRefreshing) {
            this._statusBarRefreshPending = true;
            return;
        }
        this._statusBarRefreshing = true;
        try {
            await this.metadataReady;
            const today = hrNow().format(DATE_FMT);
            const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups, today);
            this._updateCooldownPause(habits);
            const scheduled = habits.filter(habit => habit.todayActive);
            const completed = scheduled.filter(habit => habit.doneToday).length;
            const percentage = scheduled.length ? Math.round(completed / scheduled.length * 100) : 0;
            this.statusBarItem.setText(`Habits ${completed}/${scheduled.length}`);
            this.statusBarItem.setAttribute('aria-label', `Today's habit completion: ${completed} of ${scheduled.length} (${percentage}%)`);
            this.statusBarItem.setAttribute('title', `Today's habit completion: ${completed} of ${scheduled.length} (${percentage}%)`);
        } catch (error) {
            console.error('[HabitRadar] status bar progress refresh failed:', error);
            this.statusBarItem.setText('Habits —');
            this.statusBarItem.setAttribute('title', 'Habit Radar could not load today’s completion progress.');
        } finally {
            this._statusBarRefreshing = false;
            if (this._statusBarRefreshPending) {
                this._statusBarRefreshPending = false;
                this._refreshStatusBar();
            }
        }
    }

    _notifyCheckin(title, description, undo = null) {
        if (this.achievements) {
            this.achievements.notify(title, description, undo);
            return;
        }
        if (undo) this._showNudge([title, description], [{ text: 'Undo', run: undo }], 6000);
        else new Notice(`${title}\n${description}`, 5000);
    }

    // Restores the habit note to its state before a check-in. Achievement unlocks
    // already announced are kept.
    async _undoCheckin(h, before, finished) {
        const payload = habitPersistPayload(h, before);
        // Write directly: persistHabit merges completion bitmaps, which would keep today's mark.
        let stale = false;
        const ok = await safeProcessFrontMatter(this.app, h.file, fm => {
            // Refuse if another check-in on this habit has landed since.
            const current = Array.isArray(fm.slotsDoneToday) ? fm.slotsDoneToday.length : 0;
            if (current !== before.slotsDoneToday.length + 1) { stale = true; return; }
            Object.assign(fm, payload);
        });
        if (ok && stale) {
            new Notice(`Habit Radar: ${h.label} changed since that check-in, so it was not undone.`);
            return;
        }
        if (!ok) {
            new Notice('Habit Radar: could not undo the check-in.');
            return;
        }
        if (finished) {
            this._releaseDailyCompletion(h.file.path, h.todayKey);
            await this._saveAll();
        }
        await this.saveHabitBackup(h.file.path, habitBackupPayload(h, before));
        this._refreshDashboards(true);
        new Notice(`Habit Radar: check-in undone for ${h.label}.`, 3000);
    }

    async _migrateCrossHabitChainReferences(oldPath, newPath) {
        const filePrefix = `${oldPath}::`;
        const folderPrefix = `${oldPath.replace(/\/+$/, '')}/`;
        let selectedChanged = false;
        this.settings.nonNegotiables = (this.settings.nonNegotiables || []).map(value => {
            if (value.startsWith(filePrefix)) {
                selectedChanged = true;
                return `${newPath}::${value.slice(filePrefix.length)}`;
            }
            if (value.startsWith(folderPrefix)) {
                selectedChanged = true;
                return `${newPath}/${value.slice(folderPrefix.length)}`;
            }
            return value;
        });
        if (selectedChanged) await this.saveSettings();
        const files = this.app.vault.getMarkdownFiles().filter(file => {
            const folder = this.settings.habitFolder.replace(/\/+$/, '');
            return file.path.startsWith(`${folder}/`);
        });
        for (const file of files) {
            const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
            const cachedDependencies = [
                ...(Array.isArray(frontmatter.subDependsOn) ? frontmatter.subDependsOn : []),
                ...(Array.isArray(frontmatter.subHabits) ? frontmatter.subHabits
                    .filter(item => item && typeof item === 'object').map(item => item.dependsOn) : []),
            ];
            if (!cachedDependencies.some(value => typeof value === 'string'
                && (value.startsWith(filePrefix) || value.startsWith(folderPrefix)))) continue;
            let changed = false;
            const ok = await safeProcessFrontMatter(this.app, file, fm => {
                const rewrite = value => {
                    if (typeof value !== 'string') return value;
                    if (value.startsWith(filePrefix)) {
                        changed = true;
                        return `${newPath}::${value.slice(filePrefix.length)}`;
                    }
                    if (value.startsWith(folderPrefix)) {
                        changed = true;
                        return `${newPath}/${value.slice(folderPrefix.length)}`;
                    }
                    return value;
                };
                if (Array.isArray(fm.subDependsOn)) fm.subDependsOn = fm.subDependsOn.map(rewrite);
                if (Array.isArray(fm.subHabits)) {
                    fm.subHabits = fm.subHabits.map(item => item && typeof item === 'object'
                        ? { ...item, ...(item.dependsOn ? { dependsOn: rewrite(item.dependsOn) } : {}) }
                        : item);
                }
            });
            if (!ok) {
                new Notice(`Habit Radar: could not update cross-habit chain links in ${file.basename}.`);
            } else if (changed) {
            }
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

        return this._performCheckin(habits, h, idx);
    }

    async _performCheckin(habits, h, idx, penalty = false) {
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
            const globalDoneKeys = new Set();
            habits.forEach(habit => habit.slots.forEach((habitSlot, slotIndex) => {
                if (habit.slotsDoneToday.includes(slotKey(habitSlot, slotIndex))) {
                    globalDoneKeys.add(habitSlotRef(habit, habitSlot, slotIndex));
                }
            }));
            if (slot.type === 'chain' && !isChainUnlocked(
                h, idx, new Set(liveState.slotsDoneToday), globalDoneKeys)) {
                const prerequisite = slot.dependsOn
                    ? habits.flatMap(habit => habit.slots.map((habitSlot, slotIndex) => ({
                        key: habitSlotRef(habit, habitSlot, slotIndex),
                        label: `${habit.label} · ${habitSlot.name || `part ${slotIndex + 1}`}`,
                    }))).find(item => item.key === slot.dependsOn)?.label
                    : null;
                new Notice(`${h.icon} ${h.label} · ${slot.name || 'this sub-habit'} is locked until ${
                    prerequisite ? `${prerequisite} is complete` : 'earlier sub-habits are done'
                }.`);
                return false;
            }
            const before = snapshotLiveState(liveState);
            liveState.slotsDoneToday.push(key);

            const chainMult = chainMultiplier(slot, idx);
            const isFinishing = liveState.slotsDoneToday.length >= h.timesPerDay;
            const comboBonus = this._dailyComboBonus(h.file.path, h.todayKey, isFinishing);
            const reward = applyCheckin(h, liveState, penalty, this._waterMultiplier(), chainMult, comboBonus, this._revisionMultiplier());
            const { earned, finished } = reward;
            const ok = await persistHabit(this.app, h.file, habitPersistPayload(h, liveState));
            if (!ok) {
                if (finished) this._releaseDailyCompletion(h.file.path, h.todayKey);
                new Notice('Habit Radar: could not save check-in, will retry next load.');
                return false;
            }
            if (finished) await this._recordDailyCompletion(h.file.path, h.todayKey);
            await this.saveHabitBackup(h.file.path, habitBackupPayload(h, liveState));
            await this._recordAchievementEvidence(h, liveState, reward);
            await this._evaluateAchievements();

            this._refreshDashboards();
            const label = slot.name ? `${h.label} · ${slot.name}` : h.label;
            const progress = finished ? '✓' : `${liveState.slotsDoneToday.length}/${h.timesPerDay}`;
            const milestone = reward.achievement ? ` · 🏅 ${reward.achievement}-day streak` : '';
            const levelUp = reward.leveledUp ? ` · Level up: Lv${liveState.monthlyLevel}` : '';
            this._notifyCheckin(`${h.icon} ${label}`, `+${earned.toFixed(1)} XP (${formatXPBreakdown(reward)}) · ${progress}${milestone}${levelUp}`,
                () => this._undoCheckin(h, before, finished));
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
        const modal = new AllHabitsEditorModal(this.app, this, files, () => {
            this._refreshDashboards();
        });
        this._activeSubHabitEditor = modal;
        modal.open();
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

        const definitions = rows.map(row => ({
            id: row.id || createSlotId(),
            name: row.name.trim(),
            time: normalizeSlotTime(row.time),
            ...(row.days.length < WEEK_DAYS.length ? { days: row.days } : {}),
            ...(row.actionType && row.actionType !== 'none' && row.actionValue
                ? { action: `${row.actionType}:${row.actionValue}` } : {}),
            ...(row.time.trim().toLowerCase() === 'chain' && row.dependsOn
                ? { dependsOn: row.dependsOn } : {}),
        }));

        const existingSlots = await this.listAllSubHabits();
        const validKeys = new Set(existingSlots.map(item => item.key));
        const dependencies = new Map(existingSlots
            .filter(item => item.dependsOn)
            .map(item => [item.key, item.dependsOn]));
        const currentPrefix = `${file.path}::`;
        for (const key of dependencies.keys()) {
            if (key.startsWith(currentPrefix)) dependencies.delete(key);
        }
        rows.forEach((row, index) => {
            const key = `${currentPrefix}${definitions[index].id}`;
            if (definitions[index].dependsOn) dependencies.set(key, definitions[index].dependsOn);
        });
        for (const dependency of definitions.map(definition => definition.dependsOn).filter(Boolean)) {
            if (dependency && !validKeys.has(dependency)) {
                new Notice('Habit Radar: a cross-habit chain points to a missing sub-habit.');
                return false;
            }
        }
        for (const start of dependencies.keys()) {
            const visited = new Set();
            let current = start;
            while (dependencies.has(current)) {
                if (visited.has(current)) {
                    new Notice('Habit Radar: cross-habit chains cannot contain a cycle.');
                    return false;
                }
                visited.add(current);
                current = dependencies.get(current);
            }
        }

        const ok = await safeProcessFrontMatter(this.app, file, fm => {
            fm.subHabits = definitions;
            delete fm.plannedTime;
            delete fm.subAction;
            delete fm.slotIds;
            delete fm.subDependsOn;
            delete fm.subHabitDays;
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
    _openRevisionScoreModal() { new RevisionScoreModal(this.app, this).open(); }
    async _saveRevisionScore({
                                 scored: score, completed: possible, errors, errorLogPath,
                                 skipScore = false, skipErrors = false,
                             }) {
        if (!Number.isSafeInteger(score) || score < 0
            || !Number.isSafeInteger(possible) || possible <= 0 || score > possible
            || !Array.isArray(errors)
            || errors.some(error => !error || !String(error.subject || '').trim()
                || !String(error.topic || '').trim() || !String(error.fix || '').trim())) {
            new Notice('Habit Radar: enter a valid score where scored marks do not exceed completed marks.');
            return { scoreSaved: false, errorsSaved: false };
        }
        let errorsSaved = !errors.length || skipErrors;
        const scoredProperty = String(this.settings.revisionScoredProperty || '').trim();
        const completedProperty = String(this.settings.revisionCompletedProperty || '').trim();
        if (!/^[A-Za-z_][\w-]*$/.test(scoredProperty)
            || !/^[A-Za-z_][\w-]*$/.test(completedProperty)
            || scoredProperty === completedProperty) {
            new Notice('Habit Radar: revision properties must be distinct simple YAML keys.');
            return { scoreSaved: false, errorsSaved: false };
        }

        if (errors.length && !skipErrors) {
            const logTemplate = String(errorLogPath || this.settings.revisionErrorLogPath || '').trim().replace(/^\/+/, '');
            const subjectPlaceholder = '{subjectName}';
            if (!logTemplate || logTemplate.split('/').includes('..')
                || (logTemplate.includes(subjectPlaceholder) && logTemplate.split(subjectPlaceholder).length !== 2)) {
                new Notice('Habit Radar: set a valid vault-relative revision error-log path template.');
                return { scoreSaved: false, errorsSaved: false };
            }
            const errorLogs = new Map();
            for (const error of errors) {
                const subject = String(error.subject).trim();
                if (subject === '.' || subject === '..' || /[\\/]/.test(subject)) {
                    new Notice('Habit Radar: choose a valid subject folder for each error.');
                    return { scoreSaved: false, errorsSaved: false };
                }
                const logPath = logTemplate.includes(subjectPlaceholder)
                    ? logTemplate.replace(subjectPlaceholder, subject)
                    : logTemplate;
                if (logPath.split('/').includes('..')) {
                    new Notice('Habit Radar: the resolved error-log path must stay inside the vault.');
                    return { scoreSaved: false, errorsSaved: false };
                }
                const logFile = this.app.vault.getAbstractFileByPath(logPath);
                if (!(logFile instanceof TFile)) {
                    new Notice(`Habit Radar: revision error log not found for ${subject}: ${logPath}`);
                    return { scoreSaved: false, errorsSaved: false };
                }
                if (!errorLogs.has(logPath)) errorLogs.set(logPath, { file: logFile, errors: [] });
                errorLogs.get(logPath).errors.push(error);
            }
            const date = hrNow().format(DATE_FMT);
            const cell = value => String(value).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
            try {
                for (const group of errorLogs.values()) {
                    const currentContent = await this.app.vault.read(group.file);
                    if (!this._hasRevisionErrorTable(currentContent)) {
                        new Notice(`Habit Radar: error log needs a date/topic/type/fix table: ${group.file.path}`);
                        return { scoreSaved: false, errorsSaved: false };
                    }
                }
                for (const group of errorLogs.values()) {
                    let invalidTable = false;
                    await this.app.vault.process(group.file, content => {
                        if (!this._hasRevisionErrorTable(content)) {
                            invalidTable = true;
                            return content;
                        }
                        const existingRows = new Map();
                        content.split(/\r?\n/).forEach(line => {
                            existingRows.set(line, (existingRows.get(line) || 0) + 1);
                        });
                        const rows = group.errors.map((error, index) =>
                            `| ${index ? '' : date} | [[${cell(error.topic)}]] | ${cell(error.type)} | ${cell(error.fix)} |`)
                            .filter(row => {
                                const occurrences = existingRows.get(row) || 0;
                                if (!occurrences) return true;
                                existingRows.set(row, occurrences - 1);
                                return false;
                            });
                        if (!rows.length) return content;
                        const buttonIndex = content.indexOf('```button');
                        const tableEnd = content.slice(0, buttonIndex < 0 ? content.length : buttonIndex).trimEnd().length;
                        return `${content.slice(0, tableEnd)}\n${rows.join('\n')}${content.slice(tableEnd)}`;
                    });
                    if (invalidTable) throw new Error(`Revision error table changed before append: ${group.file.path}`);
                }
            } catch (error) {
                console.error('[HabitRadar] unable to append revision errors:', error);
                new Notice('Habit Radar: errors could not be added to the revision log. The score was not saved; correct the log and retry.');
                return { scoreSaved: false, errorsSaved: false };
            }
            errorsSaved = true;
            const configuredPath = String(this.settings.revisionErrorLogPath || '').trim().replace(/^\/+/, '');
            if (configuredPath !== logTemplate) {
                const previousPath = this.settings.revisionErrorLogPath;
                this.settings.revisionErrorLogPath = logTemplate;
                try { await this.saveSettings(); }
                catch (error) {
                    this.settings.revisionErrorLogPath = previousPath;
                    console.error('[HabitRadar] unable to save revision error-log path:', error);
                    new Notice('Habit Radar: errors were logged, but the updated error-log path could not be saved in settings.');
                }
            }
        }

        if (!skipScore) {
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
                                    return { scoreSaved: false, errorsSaved };
                                }
                            }
                        }
                    }
                }
                try {
                    file = await this.app.vault.create(path, `---\n${scoredProperty}: 0\n${completedProperty}: 0\n---\n`);
                } catch (err) {
                    console.error(`[HabitRadar] unable to create daily note ${path}:`, err);
                    new Notice(`Habit Radar: could not create daily note ${path}.`);
                    return { scoreSaved: false, errorsSaved };
                }
            }
            if (!(file instanceof TFile)) {
                new Notice(`Habit Radar: daily note path is not a file: ${path}`);
                return { scoreSaved: false, errorsSaved };
            }

            let invalidValue = false;
            let overScored = false;
            let savedScored = 0;
            let savedCompleted = 0;
            const ok = await safeProcessFrontMatter(this.app, file, fm => {
                const currentScored = fm[scoredProperty] == null ? 0 : Number(fm[scoredProperty]);
                const currentCompleted = fm[completedProperty] == null ? 0 : Number(fm[completedProperty]);
                if (!Number.isFinite(currentScored) || currentScored < 0
                    || !Number.isFinite(currentCompleted) || currentCompleted < 0) {
                    invalidValue = true;
                    return;
                }
                if (currentScored > currentCompleted) {
                    overScored = true;
                    return;
                }
                savedScored = currentScored + score;
                savedCompleted = currentCompleted + possible;
                if (!Number.isFinite(savedScored) || !Number.isFinite(savedCompleted)
                    || savedScored > savedCompleted) {
                    overScored = true;
                    return;
                }
                fm[scoredProperty] = savedScored;
                fm[completedProperty] = savedCompleted;
            });
            if (!ok) {
                new Notice('Habit Radar: could not update revision marks in today’s note.');
                return { scoreSaved: false, errorsSaved };
            }
            if (invalidValue) {
                new Notice('Habit Radar: revision mark values in today’s note must be valid non-negative numbers.');
                return { scoreSaved: false, errorsSaved };
            }
            if (overScored) {
                new Notice('Habit Radar: daily scored marks cannot exceed daily completed marks.');
                return { scoreSaved: false, errorsSaved };
            }
            this._revisionOverride = {
                path, scoredProperty, completedProperty, scored: savedScored, completed: savedCompleted,
            };
            this._refreshDashboards();
        }
        const revision = this._revisionStatus();
        this._refreshDashboards();
        new Notice(`📝 Revision: ${revision.scored}/${revision.completed} marks today`);
        return { scoreSaved: true, errorsSaved };
    }
    _hasRevisionErrorTable(content) {
        return content.split(/\r?\n/).some(line =>
            line.split('|').map(value => value.trim().toLowerCase()).join(',') === ',date,topic,type,fix,');
    }
    _revisionStatus() {
        const settings = this.settings;
        const scoredProperty = String(settings.revisionScoredProperty || '').trim();
        const completedProperty = String(settings.revisionCompletedProperty || '').trim();
        if (!/^[A-Za-z_][\w-]*$/.test(scoredProperty)
            || !/^[A-Za-z_][\w-]*$/.test(completedProperty)
            || scoredProperty === completedProperty) {
            return { active: false, scored: 0, completed: 0, mult: 1, invalid: true };
        }
        const path = this._dailyNotePath();
        const file = this.app.vault.getAbstractFileByPath(path);
        let scored = 0;
        let completed = 0;
        let invalid = false;
        if (this._revisionOverride?.path === path
            && this._revisionOverride.scoredProperty === scoredProperty
            && this._revisionOverride.completedProperty === completedProperty) {
            ({ scored, completed } = this._revisionOverride);
        } else if (file instanceof TFile) {
            const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
            for (const [property, assign] of [
                [scoredProperty, value => { scored = value; }],
                [completedProperty, value => { completed = value; }],
            ]) {
                const raw = frontmatter[property];
                if (raw == null || raw === '') continue;
                const value = Number(raw);
                if (Number.isFinite(value) && value >= 0) assign(value);
                else {
                    invalid = true;
                    const warningKey = `${file.path}:${property}:${String(raw)}`;
                    this._invalidRevisionWarnings ??= new Set();
                    if (!this._invalidRevisionWarnings.has(warningKey)) {
                        this._invalidRevisionWarnings.add(warningKey);
                        new Notice(`Habit Radar: "${property}" in ${file.basename} is not a valid non-negative number.`);
                    }
                }
            }
        }
        const mult = completed > 0 ? 1 + scored / completed : 1;
        if (completed > 0 && scored > completed) {
            invalid = true;
            const warningKey = `${path}:${scoredProperty}:${completedProperty}:score-exceeds-total`;
            this._invalidRevisionWarnings ??= new Set();
            if (!this._invalidRevisionWarnings.has(warningKey)) {
                this._invalidRevisionWarnings.add(warningKey);
                new Notice('Habit Radar: daily revision marks scored exceed marks completed; the score bonus is disabled until corrected.');
            }
        }
        return { active: mult > 1 && !invalid, scored, completed, mult: invalid ? 1 : mult, invalid };
    }
    _revisionMultiplier() {
        return this.settings.revisionEnabled ? this._revisionStatus().mult : 1;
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

    // Resolve the selected sub-habits against the loaded habit state for one date.
    _nonNegotiableStatus(habits) {
        const nn = (Array.isArray(this.settings.nonNegotiables) ? this.settings.nonNegotiables : [])
            .filter(Boolean).slice(0, 3);
        const byPath = new Map(habits.map(h => [h.file.path, h]));
        const items = nn.map(entry => {
            const sep = entry.lastIndexOf('::');
            if (sep < 0) return { key: entry, label: entry, done: false, notDue: false, missing: true };
            const h = byPath.get(entry.slice(0, sep));
            const ref = entry.slice(sep + 2);
            if (!h) return { key: entry, label: `Missing: ${entry.slice(0, sep)}`, done: false, notDue: false, missing: true };
            const allSlots = parseSlots(
                this.app.metadataCache.getFileCache(h.file)?.frontmatter ?? {},
                h.todayKey,
                true,
            ).slots;
            const allIndex = /^\d+$/.test(ref) ? Number(ref) : allSlots.findIndex(slot => slot.id === ref);
            const slot = allSlots[allIndex];
            if (!slot) return { key: entry, label: `Missing: ${entry}`, done: false, notDue: false, missing: true };
            const idx = h.slots.findIndex(current => current.id === slot.id);
            if (idx < 0) {
                return {
                    key: entry,
                    label: `${h.label} · ${slot.name || `part ${allIndex + 1}`}`,
                    done: false,
                    notDue: true,
                    missing: false,
                };
            }
            const activeSlot = h.slots[idx];
            return {
                key: entry,
                label: `${h.label} · ${activeSlot.name || `part ${idx + 1}`}`,
                done: h.slotsDoneToday.includes(slotKey(activeSlot, idx)),
                notDue: !h.todayActive,
            };
        });
        const due = items.filter(item => !item.notDue);
        return { items, done: due.filter(item => item.done).length, total: due.length };
    }

    // ── Nudges: reminders, at-risk warnings, quick check-in ─────────
    _globalDoneKeys(habits) {
        const keys = new Set();
        habits.forEach(habit => habit.slots.forEach((slot, index) => {
            if (habit.slotsDoneToday.includes(slotKey(slot, index))) keys.add(habitSlotRef(habit, slot, index));
        }));
        return keys;
    }

    _checkinCandidates(habits) {
        const globalDoneKeys = this._globalDoneKeys(habits);
        const candidates = [];
        for (const h of habits) {
            if (!h.todayActive || h.doneToday) continue;
            const done = new Set(h.slotsDoneToday);
            h.slots.forEach((slot, idx) => {
                if (done.has(slotKey(slot, idx))) return;
                const gate = fullSlotGate(h, slot, idx, done, this.settings, globalDoneKeys);
                if (!gate.allowed) return;
                candidates.push({ h, slot, idx, penalty: gate.penalty, name: slot.name || `part ${idx + 1}` });
            });
        }
        return candidates;
    }

    async _checkinSlotById(path, slotId) {
        await this.metadataReady;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        const match = this._checkinCandidates(habits).find(c => c.h.file.path === path && c.slot.id === slotId);
        if (!match) {
            new Notice('Habit Radar: that sub-habit is already done or not available right now.');
            return false;
        }
        return this._performCheckin(habits, match.h, match.idx, match.penalty);
    }

    async _openQuickCheckin() {
        await this.metadataReady;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        const nn = new Set(this.settings.nonNegotiables || []);
        const items = this._checkinCandidates(habits).map(c => {
            const tags = [];
            if (nn.has(`${c.h.file.path}::${c.slot.id}`) || nn.has(`${c.h.file.path}::${c.idx}`)) tags.push('non-negotiable');
            if (c.slot.type === 'point' || c.slot.type === 'range') tags.push(c.slot.raw);
            if (c.penalty) tags.push('outside window, no streak bonus');
            return { ...c, text: `${c.h.icon} ${c.h.label} · ${c.name}${tags.length ? ` (${tags.join(', ')})` : ''}` };
        });
        if (!items.length) {
            new Notice(isInCooldown(this.settings)
                ? 'Habit Radar: cooldown is active, nothing can be checked in now.'
                : 'Habit Radar: everything available today is done. 🎉');
            return;
        }
        new QuickCheckinModal(this.app, items, item => {
            this._checkinSlotById(item.h.file.path, item.slot.id).catch(error => {
                console.error('[HabitRadar] quick check-in failed:', error);
                new Notice('Habit Radar: could not check in.');
            });
        }).open();
    }

    _showNudge(lines, actions, timeout = 10000) {
        const frag = document.createDocumentFragment();
        lines.forEach((line, i) => {
            const el = document.createElement('div');
            el.className = i === 0 ? 'habit-nudge-title' : 'habit-nudge-line';
            el.textContent = line;
            frag.appendChild(el);
        });
        const row = document.createElement('div');
        row.className = 'habit-nudge-actions';
        frag.appendChild(row);
        const notice = new Notice(frag, timeout);
        actions.forEach(({ text, run }) => {
            const button = document.createElement('button');
            button.className = 'habit-nudge-button';
            button.textContent = text;
            button.addEventListener('click', event => {
                event.stopPropagation();
                notice.hide();
                Promise.resolve().then(run).catch(error => {
                    console.error('[HabitRadar] nudge action failed:', error);
                    new Notice('Habit Radar: could not complete that action.');
                });
            });
            row.appendChild(button);
        });
        return notice;
    }

    _setupNudges() {
        const tick = () => this._nudgeTick().catch(err => console.error('[HabitRadar] nudge check failed:', err));
        this.registerInterval(window.setInterval(tick, 60000));
        const startup = window.setTimeout(tick, 15000);
        this.register(() => window.clearTimeout(startup));
    }

    async _nudgeTick() {
        if (!this.settings.remindersEnabled && !this.settings.atRiskWarningsEnabled) return;
        await this.metadataReady;
        const today = hrNow().format(DATE_FMT);
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups, today);
        let changed = false;
        if (this.settings.remindersEnabled) changed = this._remindDueSlots(habits, today) || changed;
        if (this.settings.atRiskWarningsEnabled) changed = this._warnAtRisk(habits, today) || changed;
        if (changed) await this._saveAll();
    }

    _remindDueSlots(habits, today) {
        if (this.runState.reminderDate !== today || !Array.isArray(this.runState.remindedSlots)) {
            this.runState.reminderDate = today;
            this.runState.remindedSlots = [];
        }
        const reminded = new Set(this.runState.remindedSlots);
        const due = this._checkinCandidates(habits).filter(c =>
            (c.slot.type === 'point' || c.slot.type === 'range')
            && getSlotState(c.slot).state === 'active'
            && !reminded.has(`${c.h.file.path}::${c.slot.id}`));
        if (!due.length) return false;
        due.forEach(c => this.runState.remindedSlots.push(`${c.h.file.path}::${c.slot.id}`));
        const openDashboard = { text: 'Open dashboard', run: () => this._openDashboard() };
        if (due.length <= 2) {
            due.forEach(c => this._showNudge(
                [`⏰ ${c.h.icon} ${c.h.label} · ${c.name}`, `Its window is open now (${c.slot.raw}).`],
                [{ text: 'Check in', run: () => this._checkinSlotById(c.h.file.path, c.slot.id) }, openDashboard],
            ));
        } else {
            this._showNudge(
                [`⏰ ${due.length} sub-habits are due now`, due.map(c => `${c.h.icon} ${c.name}`).join(' · ')],
                [{ text: 'Check in…', run: () => this._openQuickCheckin() }, openDashboard],
            );
        }
        return true;
    }

    _warnAtRisk(habits, today) {
        const s = this.settings;
        if (this.runState.atRiskWarnedDate === today || !isValidTime(s.cooldownStart)) return false;
        const lead = Math.min(Math.max(Number(s.atRiskLeadMins) || 0, 5), 240);
        const [ch, cm] = s.cooldownStart.split(':').map(Number);
        const now = hrNow();
        const start = now.clone().startOf('day').add(ch, 'hours').add(cm, 'minutes');
        const warnFrom = start.clone().subtract(lead, 'minutes');
        // Only evening cooldowns: an after-midnight start would warn about a day that has just begun.
        if (warnFrom.hours() < 12 || now.isBefore(warnFrom) || now.isSameOrAfter(start)) return false;
        this.runState.atRiskWarnedDate = today;

        const pendingNn = this._nonNegotiableStatus(habits).items
            .filter(item => !item.notDue && !item.done && !item.missing);
        const xpAtStake = habits
            .filter(h => h.xpTodayDate === today)
            .reduce((sum, h) => sum + (Number(h.xpToday) || 0), 0);
        const streaks = habits
            .filter(h => h.todayActive && !h.doneToday && h.streak > 0)
            .sort((a, b) => b.streak - a.streak);
        if (!pendingNn.length && !streaks.length) return true;

        const minsLeft = Math.max(1, start.diff(now, 'minutes'));
        const lines = [isCooldownPaused(s)
            ? `⚠️ Evening check: ${formatCountdown(minsLeft)} until the usual cooldown`
            : `⚠️ Cooldown starts ${formatCountdown(minsLeft)}`];
        if (pendingNn.length) {
            lines.push(`Non-negotiables left: ${pendingNn.map(item => item.label).join(', ')}`
                + (xpAtStake > 0 ? ` (${xpAtStake.toFixed(1)} XP at stake)` : ''));
        }
        if (streaks.length) {
            const shown = streaks.slice(0, 4).map(h => `🔥${h.streak} ${h.icon} ${h.label}`);
            if (streaks.length > 4) shown.push(`+${streaks.length - 4} more`);
            lines.push(`Streaks at risk: ${shown.join(' · ')}`);
        }
        this._showNudge(lines, [
            { text: 'Check in…', run: () => this._openQuickCheckin() },
            { text: 'Open dashboard', run: () => this._openDashboard() },
        ], 30000);
        return true;
    }

    // ── Non-negotiables ────────────────────────────────────────────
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
        const nn = (Array.isArray(this.settings.nonNegotiables) ? this.settings.nonNegotiables : [])
            .filter(Boolean).slice(0, 3);
        if (!nn.length) return;

        const penaltyDate = this._nonNegotiablePenaltyDate();
        if (!penaltyDate || this.runState.nnPenaltyDate === penaltyDate) return;

        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups, penaltyDate);
        const status = this._nonNegotiableStatus(habits);
        const allMet = status.items.every(item => item.notDue || item.done);

        if (allMet) {
            this.runState.nnPenaltyDate = penaltyDate;
            await this._saveAll();
            return;
        }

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
            this.runState.nnPenaltyAppliedDate = penaltyDate;
            this.runState.nnPenaltyAmount = wiped;
            await this._saveAll();
        } else {
            this._refreshDashboards();
            new Notice('Habit Radar: the non-negotiable XP penalty could not be fully applied; it will retry automatically.');
            return;
        }
        this._refreshDashboards();
        new Notice(`⚠ Non-negotiables missed — ${wiped.toFixed(1)} monthly XP removed from ${moment(penaltyDate, DATE_FMT).format('MMM D')}.`);
    }

    // Return stable slot keys and labels for non-negotiable and chain selectors.
    async listAllSubHabits() {
        const out = [];
        const files = this.app.vault.getMarkdownFiles()
            .filter(file => file.path.startsWith(`${this.settings.habitFolder.replace(/\/+$/, '')}/`));
        for (const file of files) {
            const fm = { ...(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) };
            await ensureHabitFormat(this.app, file, fm, file.basename, this.habitBackups);
            const target = (Array.isArray(fm.target) ? fm.target : [fm.target ?? 0])
                .map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
            const { slots } = parseSlots(fm, hrNow().format(DATE_FMT), true);
            slots.forEach((slot, i) => {
                const name = slot.name || `part ${i + 1}`;
                const scheduledDays = target.filter(day => slot.days.includes(day));
                const daysLabel = scheduledDays.length === 7 ? 'Every day'
                    : scheduledDays.length === 5 && [1, 2, 3, 4, 5].every(day => scheduledDays.includes(day)) ? 'Weekdays'
                        : scheduledDays.length === 2 && [0, 6].every(day => scheduledDays.includes(day)) ? 'Weekends'
                            : scheduledDays.map(day => WEEK_DAY_LABELS[day]).join(', ') || 'No scheduled days';
                const previous = slots.slice(0, i).reverse().find(candidate =>
                    candidate.days.some(day => slot.days.includes(day)));
                const title = String(fm.title || file.basename);
                const icon = String(fm.icon || '❓');
                out.push({
                    key: `${file.path}::${slot.id}`,
                    label: `${icon} ${title} · ${name} (${daysLabel})`,
                    file,
                    habit: title,
                    icon,
                    name,
                    daysLabel,
                    days: scheduledDays,
                    dependsOn: slot.dependsOn || '',
                });
            });
        }
        return out;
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
        this.cooldownTimeInputs = [];
        containerEl.createEl('h2', { text: 'Habit Radar Settings' });
        containerEl.createEl('h3', { text: 'Habit system' });

        new Setting(containerEl)
            .setName('Habit folder')
            .setDesc('Folder containing your habit Markdown files.')
            .addText(text => text
                .setPlaceholder('habits')
                .setValue(this.plugin.settings.habitFolder)
                .onChange(async value => {
                    this.plugin.settings.habitFolder = value.trim().replace(/^\/+|\/+$/g, '');
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                    this.plugin._refreshProgressViews();
                }));

        new Setting(containerEl)
            .setName('Cooldown start')
            .setDesc('Start of the cooldown period, in 24-hour HH:MM format.')
            .addText(text => {
                const input = text.inputEl;
                this.cooldownTimeInputs.push(input);
                input.disabled = isInCooldown(this.plugin.settings);
                input.setAttribute('aria-disabled', String(input.disabled));
                text.setPlaceholder('22:30')
                    .setValue(this.plugin.settings.cooldownStart)
                    .onChange(async value => {
                        if (isInCooldown(this.plugin.settings)) {
                            input.value = this.plugin.settings.cooldownStart;
                            input.disabled = true;
                            new Notice('Habit Radar: cooldown times cannot be changed while cooldown is active.');
                            return;
                        }
                        if (!isValidTime(value)) {
                            new Notice('Habit Radar: enter a valid cooldown start time (HH:MM).');
                            return;
                        }
                        this.plugin.settings.cooldownStart = value;
                        await this.plugin.saveSettings();
                        this.plugin._refreshDashboards();
                    });
            });

        new Setting(containerEl)
            .setName('Cooldown end')
            .setDesc('End of the cooldown period, in 24-hour HH:MM format.')
            .addText(text => {
                const input = text.inputEl;
                this.cooldownTimeInputs.push(input);
                input.disabled = isInCooldown(this.plugin.settings);
                input.setAttribute('aria-disabled', String(input.disabled));
                text.setPlaceholder('05:30')
                    .setValue(this.plugin.settings.cooldownEnd)
                    .onChange(async value => {
                        if (isInCooldown(this.plugin.settings)) {
                            input.value = this.plugin.settings.cooldownEnd;
                            input.disabled = true;
                            new Notice('Habit Radar: cooldown times cannot be changed while cooldown is active.');
                            return;
                        }
                        if (!isValidTime(value)) {
                            new Notice('Habit Radar: enter a valid cooldown end time (HH:MM).');
                            return;
                        }
                        this.plugin.settings.cooldownEnd = value;
                        await this.plugin.saveSettings();
                        this.plugin._refreshDashboards();
                    });
            });

        new Setting(containerEl)
            .setName('Pause cooldown during slumps')
            .setDesc('If no day in the past week had every scheduled habit completed, keep check-ins open in the evening until you complete a full day again.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.pauseCooldownInSlump !== false)
                .onChange(async value => {
                    this.plugin.settings.pauseCooldownInSlump = value;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                }));

        containerEl.createEl('h3', { text: 'Water system' });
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

        containerEl.createEl('h3', { text: 'Revision system' });
        new Setting(containerEl)
            .setName('Enable revision score bonus')
            .setDesc('Use marks scored compared with marks completed in the daily note to increase XP.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.revisionEnabled)
                .onChange(async value => {
                    this.plugin.settings.revisionEnabled = value;
                    await this.plugin.saveSettings();
                    this.display();
                    this.plugin._refreshDashboards();
                }));

        new Setting(containerEl)
            .setName('Marks scored property')
            .setDesc('Daily-note frontmatter property containing the marks scored.')
            .addText(text => text
                .setPlaceholder('marksScored')
                .setValue(this.plugin.settings.revisionScoredProperty)
                .onChange(async value => {
                    const property = value.trim() || DEFAULT_SETTINGS.revisionScoredProperty;
                    if (!/^[A-Za-z_][\w-]*$/.test(property)
                        || property === this.plugin.settings.revisionCompletedProperty) {
                        new Notice('Habit Radar: revision properties must be distinct simple YAML keys.');
                        return;
                    }
                    this.plugin.settings.revisionScoredProperty = property;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                }));

        new Setting(containerEl)
            .setName('Marks completed property')
            .setDesc('Daily-note frontmatter property containing the marks completed.')
            .addText(text => text
                .setPlaceholder('marksCompleted')
                .setValue(this.plugin.settings.revisionCompletedProperty)
                .onChange(async value => {
                    const property = value.trim() || DEFAULT_SETTINGS.revisionCompletedProperty;
                    if (!/^[A-Za-z_][\w-]*$/.test(property)
                        || property === this.plugin.settings.revisionScoredProperty) {
                        new Notice('Habit Radar: revision properties must be distinct simple YAML keys.');
                        return;
                    }
                    this.plugin.settings.revisionCompletedProperty = property;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                }));

        new Setting(containerEl)
            .setName('Revision error log path')
            .setDesc('Vault-relative Markdown path or template. Use {subjectName} to write errors to each subject’s own log; topic suggestions come from subjects/{subjectName}/notes.')
            .addText(text => text
                .setPlaceholder('subjects/{subjectName}/error log.md')
                .setValue(this.plugin.settings.revisionErrorLogPath)
                .onChange(async value => {
                    const path = value.trim().replace(/^\/+/, '');
                    if (path.split('/').includes('..')
                        || (path.includes('{subjectName}') && path.split('{subjectName}').length !== 2)) {
                        new Notice('Habit Radar: revision error-log path must stay inside the vault.');
                        return;
                    }
                    this.plugin.settings.revisionErrorLogPath = path || DEFAULT_SETTINGS.revisionErrorLogPath;
                    await this.plugin.saveSettings();
                }));

        containerEl.createEl('h3', { text: 'Reminders' });
        new Setting(containerEl)
            .setName('Sub-habit reminders')
            .setDesc('Show a notice with a check-in button when a timed sub-habit\'s window opens. Each sub-habit is reminded once per day.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.remindersEnabled)
                .onChange(async value => {
                    this.plugin.settings.remindersEnabled = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('At-risk warnings')
            .setDesc('Before cooldown starts, warn about unfinished non-negotiables (and the XP at stake) and streaks that would break.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.atRiskWarningsEnabled)
                .onChange(async value => {
                    this.plugin.settings.atRiskWarningsEnabled = value;
                    await this.plugin.saveSettings();
                    this.display();
                }));

        if (this.plugin.settings.atRiskWarningsEnabled) {
            new Setting(containerEl)
                .setName('Warning lead time (minutes)')
                .setDesc('How long before cooldown starts to show the at-risk warning (5–240).')
                .addText(text => text
                    .setPlaceholder('30')
                    .setValue(String(this.plugin.settings.atRiskLeadMins))
                    .onChange(async value => {
                        const mins = Number(value);
                        if (!Number.isInteger(mins) || mins < 5 || mins > 240) return;
                        this.plugin.settings.atRiskLeadMins = mins;
                        await this.plugin.saveSettings();
                    }));
        }

        new Setting(containerEl)
            .setName('Open dashboard on startup')
            .setDesc('Reveal the habit dashboard when the vault opens. Clicking the status bar count also opens it.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.openDashboardOnStartup)
                .onChange(async value => {
                    this.plugin.settings.openDashboardOnStartup = value;
                    await this.plugin.saveSettings();
                }));

        containerEl.createEl('h3', { text: 'Automation system' });
        new Setting(containerEl)
            .setName('Daily Python script')
            .setDesc('Optional .py file to run once per day when the vault is open. Use a vault-relative or absolute path; desktop only.')
            .addText(text => text
                .setPlaceholder('scripts/daily.py')
                .setValue(this.plugin.settings.pythonScriptPath)
                .onChange(async value => {
                    this.plugin.settings.pythonScriptPath = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Python executable')
            .setDesc('Executable name or path used to run the daily script.')
            .addText(text => text
                .setPlaceholder('python3')
                .setValue(this.plugin.settings.pythonExecutable)
                .onChange(async value => {
                    this.plugin.settings.pythonExecutable = value.trim() || 'python3';
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Test daily script')
            .setDesc('Run the configured script immediately without changing its automatic daily run.')
            .addButton(button => button
                .setButtonText('Run now')
                .setDisabled(!Platform.isDesktopApp)
                .onClick(() => this.plugin._runDailyPython(true).catch(error => {
                    console.error('[HabitRadar] manual Python script run failed:', error);
                    new Notice('Habit Radar: could not run the Python script. See the developer console.');
                })));

        containerEl.createEl('h3', { text: 'Sub-habit system' });
        new Setting(containerEl)
            .setName('Non-negotiable sub-habits')
            .setDesc('Select up to three sub-habits. If any scheduled selection is incomplete one hour after cooldown starts, all monthly XP earned that day is removed.');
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

        const availableKeys = new Set(subHabits.map(subHabit => subHabit.key));
        const current = Array.isArray(this.plugin.settings.nonNegotiables)
            ? this.plugin.settings.nonNegotiables
            : [];
        const saved = [...new Set(current.filter(key => availableKeys.has(key)))].slice(0, 3);
        const selected = new Set(saved);
        if (saved.length !== current.length || saved.some((key, index) => key !== current[index])) {
            this.plugin.settings.nonNegotiables = saved;
            await this.plugin.saveSettings();
            this.plugin._refreshDashboards();
        }
        for (const subHabit of subHabits) {
            const label = containerEl.createEl('label', { cls: 'habit-nn-item' });
            const checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
            checkbox.checked = selected.has(subHabit.key);
            checkbox.disabled = !checkbox.checked && selected.size >= 3;
            label.createEl('span', { text: subHabit.label });
            checkbox.onchange = async () => {
                if (checkbox.checked && selected.size >= 3) {
                    checkbox.checked = false;
                    new Notice('Habit Radar: choose no more than three non-negotiables.');
                    return;
                }
                if (checkbox.checked) selected.add(subHabit.key);
                else selected.delete(subHabit.key);
                containerEl.querySelectorAll('input[type="checkbox"]').forEach(input => {
                    input.disabled = !input.checked && selected.size >= 3;
                });
                this.plugin.settings.nonNegotiables = [...selected];
                await this.plugin.saveSettings();
                this.plugin._refreshDashboards();
                this.plugin._refreshProgressViews();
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
        const chainPlacements = new Map();
        weekdays.forEach(({ day }) => {
            const dayItems = subHabits.filter(item => item.days.includes(day));
            const positions = new Map(dayItems
                .filter(item => item.isTimed && !item.invalidTime)
                .map(item => [item.key, { start: item.startMinute, end: item.endMinute }]));
            const pending = dayItems.filter(item => item.isChain);
            let changed = true;
            while (changed && pending.length) {
                changed = false;
                for (let i = pending.length - 1; i >= 0; i--) {
                    const item = pending[i];
                    const previous = dayItems.find(candidate => candidate.key === item.chainAfterKey);
                    const previousPosition = positions.get(item.chainAfterKey);
                    if (!previous || !previousPosition) continue;
                    const start = Math.min(previousPosition.end + 5, 24 * 60 - 45);
                    positions.set(item.key, { start, end: Math.min(start + 45, 24 * 60) });
                    item.chainAfterName = previous.name;
                    pending.splice(i, 1);
                    changed = true;
                }
            }
            chainPlacements.set(day, positions);
        });
        const allDay = grid.createEl('div', { cls: 'hr-subhabit-anytime-row' });
        allDay.createEl('div', { cls: 'hr-subhabit-time-heading', text: 'Any time' });
        weekdays.forEach(({ day }) => {
            const cell = allDay.createEl('div', { cls: 'hr-subhabit-anytime-cell' });
            const allDayItems = subHabits
                .filter(item => item.days.includes(day)
                    && (!item.isTimed || item.invalidTime)
                    && !(item.isChain && chainPlacements.get(day)?.has(item.key)));
            const allDayByKey = new Map(allDayItems.map(item => [item.key, item]));
            const chainDepth = (item, seen = new Set()) => {
                if (!item.isChain || !allDayByKey.has(item.chainAfterKey) || seen.has(item.key)) return 0;
                seen.add(item.key);
                return 1 + chainDepth(allDayByKey.get(item.chainAfterKey), seen);
            };
            allDayItems.sort((a, b) => chainDepth(a) - chainDepth(b));
            allDayItems.forEach(item => {
                const event = cell.createEl('div', { cls: 'hr-subhabit-event is-anytime' });
                const prerequisite = allDayByKey.get(item.chainAfterKey);
                event.createEl('span', { cls: 'hr-subhabit-event-time',
                    text: item.isChain ? `Chain · after ${item.chainAfterName || prerequisite?.name || 'previous sub-habit'}` : 'Any time' });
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
            const positions = chainPlacements.get(day);
            const items = subHabits
                .filter(item => item.days.includes(day)
                    && ((item.isTimed && !item.invalidTime) || (item.isChain && positions?.has(item.key))))
                .map(item => ({ ...item, timelineStart: positions?.get(item.key)?.start ?? item.startMinute,
                    timelineEnd: positions?.get(item.key)?.end ?? item.endMinute }))
                .sort((a, b) => a.timelineStart - b.timelineStart || a.name.localeCompare(b.name));
            const laneEnds = [];
            const positioned = items.map(item => {
                let column = laneEnds.findIndex(end => end <= item.timelineStart);
                if (column < 0) column = laneEnds.length;
                laneEnds[column] = item.timelineEnd ?? item.timelineStart + 45;
                return { item, column };
            });
            const columnCount = Math.max(laneEnds.length, 1);
            positioned.forEach(({ item, column }) => {
                const duration = Math.max((item.timelineEnd ?? item.timelineStart + 45) - item.timelineStart, 0);
                const top = item.timelineStart / 60 * hourHeight;
                const height = Math.max(24, Math.min(duration * hourHeight / 60, 24 * hourHeight - top));
                const event = lane.createEl('div', {
                    cls: 'hr-subhabit-event',
                    attr: {
                        style: `top:${top}px;height:${height}px;left:calc(${column * 100 / columnCount}% + 2px);width:calc(${100 / columnCount}% - 4px)`,
                        title: `${item.name} · ${item.habit} · ${item.isChain ? `after ${item.chainAfterName}` : item.time}`,
                    },
                });
                event.createEl('span', { cls: 'hr-subhabit-event-time', text: item.isChain ? `↳ after ${item.chainAfterName}` : item.time });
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


/* ── Achievements (bundled for Obsidian mobile) ─────────────── */
const VIEW_TYPE = 'habit-radar-achievements-graph';
const COL = { common:'#8b93a3', rare:'#2bb3c6', epic:'#8a5cff', legend:'#e0a92a' };
const RAD = { common:8, rare:10, epic:12, legend:15 };
const INT = { common:0, rare:1, epic:2, legend:3 };
const KICK = { common:'Achievement Unlocked', rare:'Rare', epic:'Epic', legend:'Legendary' };
const MOTION = typeof window.matchMedia !== 'function'
    || !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const SOUND = true;

// Snapshot contract — build this at the check-in call site from Habit Radar's own state:
//   { level, totalChecks, maxStreak, maxNonNegStreak, fullHouseStreak, perfectMonth,
//     waterBonusDays, streakRestored, srBacklogCleared,
//     habits:[{name,streak}], nonNegotiables:[{streak}] }
const REGISTRY = [
    { id:'first-light', label:'First Light', desc:'Your first check-in', rarity:'common', branch:'root', tier:0, requires:[], check:s=>s.totalChecks>=1||s.hasHistoricalCompletion===true },
    { id:'kindling', label:'Kindling', desc:'7-day streak on any habit', rarity:'common', branch:'con', tier:1, requires:['first-light'], check:s=>s.maxStreak>=7 },
    { id:'on-fire', label:'On Fire', desc:'30-day streak on any habit', rarity:'rare', branch:'con', tier:2, requires:['kindling'], check:s=>s.maxStreak>=30 },
    { id:'relentless', label:'Relentless', desc:'100-day streak on any habit', rarity:'epic', branch:'con', tier:3, requires:['on-fire'], check:s=>s.maxStreak>=100 },
    { id:'unbreakable', label:'Unbreakable', desc:'365-day streak on any habit', rarity:'legend', branch:'con', tier:4, requires:['relentless'], check:s=>s.maxStreak>=365 },
    { id:'perfect-storm', label:'Perfect Storm', desc:'Every habit at a 30-day streak at once', rarity:'legend', branch:'con', tier:3, requires:['on-fire'], check:s=>s.habits&&s.habits.length>0&&s.habits.every(h=>h.streak>=30) },
    { id:'apprentice', label:'Apprentice', desc:'Reach level 10', rarity:'common', branch:'mas', tier:1, requires:['first-light'], check:s=>s.level>=10 },
    { id:'seasoned', label:'Seasoned', desc:'Reach level 25', rarity:'rare', branch:'mas', tier:2, requires:['apprentice'], check:s=>s.level>=25 },
    { id:'veteran', label:'Veteran', desc:'Reach level 50', rarity:'epic', branch:'mas', tier:3, requires:['seasoned'], check:s=>s.level>=50 },
    { id:'ascendant', label:'Ascendant', desc:'Reach level 100', rarity:'legend', branch:'mas', tier:4, requires:['veteran'], check:s=>s.level>=100 },
    { id:'dabbler', label:'Dabbler', desc:'Track 5 habits', rarity:'common', branch:'bre', tier:1, requires:['first-light'], check:s=>s.habits&&s.habits.length>=5 },
    { id:'well-rounded', label:'Well-Rounded', desc:'8 habits, each on a 7-day streak', rarity:'rare', branch:'bre', tier:2, requires:['dabbler'], check:s=>s.habits&&s.habits.length>=8&&s.habits.every(h=>h.streak>=7) },
    { id:'full-house', label:'Full House', desc:'Every habit completed daily, 30 days running', rarity:'epic', branch:'bre', tier:3, requires:['well-rounded'], check:s=>s.fullHouseStreak>=30 },
    { id:'grand-slam', label:'Grand Slam', desc:'A perfect calendar month, no gaps', rarity:'legend', branch:'bre', tier:4, requires:['full-house'], check:s=>s.perfectMonth===true },
    { id:'line-sand', label:'Line in the Sand', desc:'Set your first non-negotiable', rarity:'common', branch:'dis', tier:1, requires:['first-light'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>=1 },
    { id:'iron-month', label:'Iron Month', desc:'All non-negotiables held 30 days', rarity:'rare', branch:'dis', tier:2, requires:['line-sand'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>0&&s.nonNegotiables.every(n=>n.streak>=30) },
    { id:'immovable', label:'Immovable', desc:'180-day non-negotiable streak', rarity:'epic', branch:'dis', tier:3, requires:['iron-month'], check:s=>s.maxNonNegStreak>=180 },
    { id:'sworn', label:'Sworn', desc:'365 days, no non-negotiable missed', rarity:'legend', branch:'dis', tier:4, requires:['immovable'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>0&&s.nonNegotiables.every(n=>n.streak>=365) },
    { id:'scribe', label:'Scribe', desc:'Attach your first reflection note to a habit', rarity:'common', branch:'vau', tier:1, requires:['first-light'], check:(s,v)=>v.reflectionNotes>=1 },
    { id:'chronicler', label:'Chronicler', desc:'30-day daily-note streak', rarity:'rare', branch:'vau', tier:2, requires:['scribe'], check:(s,v)=>v.dailyNoteStreak>=30 },
    { id:'cartographer', label:'Cartographer', desc:'100 internal links across the vault', rarity:'rare', branch:'vau', tier:1, requires:['first-light'], check:(s,v)=>v.links>=100 },
    { id:'loremaster', label:'Loremaster', desc:'50 habit-reflection notes written', rarity:'epic', branch:'vau', tier:2, requires:['cartographer'], check:(s,v)=>v.reflectionNotes>=50 },
    { id:'magnum-opus', label:'Magnum Opus', desc:'250,000 words across the vault', rarity:'legend', branch:'vau', tier:3, requires:['loremaster'], check:(s,v)=>v.words>=250000 },
    { id:'hydrated', label:'Hydrated', desc:'Water-intake bonus hit 30 days', rarity:'rare', branch:'hid', tier:1, requires:['first-light'], hidden:true, check:s=>s.waterBonusDays>=30 },
    { id:'phoenix', label:'Phoenix', desc:'Restore a broken streak within the grace window', rarity:'rare', branch:'hid', tier:1, requires:['first-light'], hidden:true, check:s=>s.streakRestored===true },
    { id:'total-recall', label:'Total Recall', desc:'Clear a spaced-repetition review backlog', rarity:'rare', branch:'hid', tier:1, requires:['first-light'], hidden:true, check:s=>s.srBacklogCleared===true },
    { id:'completionist', label:'Completionist', desc:'Unlock every other achievement', rarity:'legend', branch:'hid', tier:4, requires:['unbreakable','ascendant','grand-slam','sworn','magnum-opus'], hidden:true, check:null }
];
const ANG = { con:-Math.PI/2, mas:-Math.PI/6, bre:Math.PI/6, dis:Math.PI/2, vau:5*Math.PI/6, hid:7*Math.PI/6, root:0 };
const ICON = {
    common:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg>',
    rare:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c1 4 5 5 5 9a5 5 0 0 1-10 0c0-2 1-3 2-4 .5 1.5 1.5 2 3-1z"/></svg>',
    epic:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.7 5.5 6 .9-4.3 4.2 1 6L12 17l-5.4 2.6 1-6L3.3 9.4l6-.9z"/></svg>',
    legend:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5v1a3 3 0 0 0 3 3M16 6h3v1a3 3 0 0 1-3 3"/><path d="M10 14h4M9 20h6M12 14v6"/></svg>'
};
function hexA(h,a){const n=parseInt(h.slice(1),16);return 'rgba('+(n>>16&255)+','+(n>>8&255)+','+(n&255)+','+a+')';}

const CSS = `
.hra-wrap{position:fixed;top:max(env(safe-area-inset-top, 0px), 38px);left:50%;transform:translateX(-50%);z-index:9999;width:420px;max-width:calc(100vw - 32px);display:flex;flex-direction:column;align-items:center;gap:10px;padding:0;pointer-events:none}
.hra-toast{position:relative;overflow:hidden;display:flex;align-items:center;gap:12px;width:100%;padding:13px 16px;color:var(--text-normal);background:color-mix(in srgb, var(--background-secondary) 20%, transparent);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);border:1px solid color-mix(in srgb, var(--background-modifier-border) 72%, white 28%);border-radius:999px;box-shadow:0 16px 44px rgba(0,0,0,.3),0 3px 10px rgba(0,0,0,.12),inset 0 0 0 1px var(--rc-glow);transform:translateY(-100px) scaleX(.02) scaleY(.14);transform-origin:center top;box-sizing:border-box}
.hra-toast.in{animation:hraIn .78s cubic-bezier(.2,.8,.25,1) forwards}
.hra-toast.out{animation:hraOut .38s cubic-bezier(.4,0,.8,.2) forwards}
@keyframes hraIn{0%{transform:translateY(-100px) scaleX(.02) scaleY(.14);opacity:0}42%{transform:translateY(0) scaleX(.02) scaleY(.14);opacity:1}72%{transform:translateY(0) scaleX(1.04) scaleY(1);opacity:1}88%{transform:translateY(0) scaleX(.98) scaleY(1);opacity:1}100%{transform:translateY(0) scaleX(1) scaleY(1);opacity:1}}
@keyframes hraOut{to{transform:translateY(-35%) scale(.97);opacity:0}}
.hra-ico{flex:0 0 auto;width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:var(--rc);box-shadow:0 3px 10px var(--rc-glow)}
.hra-ico svg{width:24px;height:24px}
.hra-ico-checkin{color:#fff;font-size:25px;font-weight:800}
.hra-txt{min-width:0;flex:1}
.hra-kicker{font-size:11px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;color:var(--rc);margin-bottom:2px}
.hra-name{font-size:14px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hra-desc{font-size:12px;color:var(--text-muted);line-height:1.35;margin-top:2px}
.hra-fx{position:fixed;inset:0;pointer-events:none;z-index:9998;overflow:hidden}
.hra-wave{position:absolute;border-radius:50%;transform:translate(-50%,-50%);pointer-events:none;-webkit-mask:radial-gradient(circle,transparent 50%,#000 57%,#000 82%,transparent 87%);mask:radial-gradient(circle,transparent 50%,#000 57%,#000 82%,transparent 87%)}
.hra-graph-view{padding:0 !important;position:relative;overflow:hidden}
.hra-graph-view svg{width:100%;height:100%;display:block;cursor:grab;background:var(--background-primary)}
.hra-graph-view svg.drag{cursor:grabbing}
.hra-graph-view line{stroke:var(--background-modifier-border)}
.hra-graph-view line.on{stroke:var(--text-faint)}
.hra-graph-view text{fill:var(--text-muted);font-size:11px;text-anchor:middle;pointer-events:none;user-select:none}
.hra-graph-view circle{cursor:pointer}
.hra-legend{position:absolute;bottom:10px;left:12px;display:flex;gap:12px;font-size:12px;color:var(--text-muted);pointer-events:none}
.hra-legend i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;vertical-align:middle}
`;

// ---- audio (original bell fanfare) ----
function impulse(ac,dur,decay){const n=ac.sampleRate*dur,b=ac.createBuffer(2,n,ac.sampleRate);for(let ch=0;ch<2;ch++){const d=b.getChannelData(ch);for(let i=0;i<n;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/n,decay);}return b;}
function bell(ac,freq,t0,dur,peak){const o=ac.createOscillator(),m=ac.createOscillator(),mg=ac.createGain(),g=ac.createGain();o.type='sine';o.frequency.value=freq;m.type='sine';m.frequency.value=freq*2.01;mg.gain.value=freq*1.5;m.connect(mg).connect(o.frequency);g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(peak,t0+.006);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);o.connect(g).connect(ac.master);o.start(t0);m.start(t0);o.stop(t0+dur+.02);m.stop(t0+dur+.02);}
function tone(ac,freq,t0,dur,peak,type){const o=ac.createOscillator(),g=ac.createGain();o.type=type||'triangle';o.frequency.value=freq;g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(peak,t0+.02);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);o.connect(g).connect(ac.master);o.start(t0);o.stop(t0+dur+.02);}
function noise(ac,t0,dur,peak,hp){const src=ac.createBufferSource(),b=ac.createBuffer(1,ac.sampleRate*dur,ac.sampleRate),d=b.getChannelData(0);for(let i=0;i<d.length;i++)d[i]=(Math.random()*2-1)*(1-i/d.length);src.buffer=b;const f=ac.createBiquadFilter();f.type='highpass';f.frequency.value=hp||4000;const g=ac.createGain();g.gain.setValueAtTime(peak,t0);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);src.connect(f).connect(g).connect(ac.master);src.start(t0);src.stop(t0+dur);}
const NOTE = {C2:65.41,C3:130.81,C4:261.63,E4:329.63,G4:392,C5:523.25,G5:783.99,C6:1046.5,E6:1318.51,G6:1567.98,C7:2093};

class AchievementGraphView extends ItemView {
    constructor(leaf, ach){ super(leaf); this.ach = ach; }
    getViewType(){ return VIEW_TYPE; }
    getDisplayText(){ return 'Achievements'; }
    getIcon(){ return 'trophy'; }
    async onOpen(){ this.build(); }
    async onClose(){ if(this.raf) cancelAnimationFrame(this.raf); }
    refresh(){ if(this.paint) this.paint(); }
    build(){
        const host=this.contentEl; host.empty(); host.addClass('hra-graph-view');
        const svg=host.createSvg('svg'), g=svg.createSvg('g');
        const legend=host.createDiv('hra-legend');
        ['common','rare','epic','legend'].forEach(r=>{const s=legend.createSpan();const swatch=s.createEl('i');swatch.style.background=COL[r];s.appendText(r[0].toUpperCase()+r.slice(1));});
        const CX=440,CY=330;
        const nodes=REGISTRY.map(a=>{const ang=ANG[a.branch]+(Math.random()-.5)*.5,r=a.tier*98;return {a,x:CX+Math.cos(ang)*r+(Math.random()-.5)*20,y:CY+Math.sin(ang)*r+(Math.random()-.5)*20,vx:0,vy:0,fx:null,fy:null};});
        const map={}; nodes.forEach(n=>map[n.a.id]=n);
        const links=[]; nodes.forEach(n=>n.a.requires.forEach(p=>{if(map[p])links.push({s:map[p],t:n});}));
        const lineEls=links.map(()=>g.createSvg('line'));
        const nodeEls=nodes.map(n=>{
            const c=g.createSvg('circle'); c.setAttr('r',RAD[n.a.rarity]);
            const t=g.createSvg('text');
            c.addEventListener('pointerdown',e=>this.startDrag(e,n));
            c.addEventListener('click',()=>{if(!this.moved){const u=this.ach.isUnlocked(n.a.id);new Notice((u?'\u2713 ':'\uD83D\uDD12 ')+n.a.label+' \u2014 '+(n.a.hidden&&!u?'hidden':n.a.desc));}});
            return {c,t,n};
        });
        let tx=0,ty=0,scale=1;
        const applyView=()=>g.setAttr('transform',`translate(${tx},${ty}) scale(${scale})`);
        const toWorld=(cx,cy)=>({x:(cx-tx)/scale,y:(cy-ty)/scale});
        this.paint=()=>{
            links.forEach((l,i)=>lineEls[i].toggleClass('on',this.ach.isUnlocked(l.s.a.id)&&this.ach.isUnlocked(l.t.a.id)));
            nodeEls.forEach(({c,t,n})=>{const u=this.ach.isUnlocked(n.a.id),col=COL[n.a.rarity];
                t.setText(n.a.hidden&&!u?'???':n.a.label);
                if(u){c.setAttr('fill',col);c.setAttr('stroke',col);c.setAttr('stroke-width',2);c.removeAttribute('stroke-dasharray');c.style.filter=`drop-shadow(0 0 6px ${col}aa)`;}
                else{c.setAttr('fill','var(--background-modifier-border)');c.setAttr('stroke','var(--text-faint)');c.setAttr('stroke-width',1.5);c.setAttr('stroke-dasharray','3 3');c.style.filter='none';}});
        };
        const render=()=>{
            links.forEach((l,i)=>{const e=lineEls[i];e.setAttr('x1',l.s.x);e.setAttr('y1',l.s.y);e.setAttr('x2',l.t.x);e.setAttr('y2',l.t.y);});
            nodeEls.forEach(({c,t,n})=>{c.setAttr('cx',n.x);c.setAttr('cy',n.y);t.setAttr('x',n.x);t.setAttr('y',n.y+RAD[n.a.rarity]+13);});
        };
        const tick=()=>{
            for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){const a=nodes[i],b=nodes[j];let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy||.01,d=Math.sqrt(d2);const f=4200/d2;dx/=d;dy/=d;a.vx+=dx*f;a.vy+=dy*f;b.vx-=dx*f;b.vy-=dy*f;}
            links.forEach(l=>{let dx=l.t.x-l.s.x,dy=l.t.y-l.s.y,d=Math.hypot(dx,dy)||.01;const f=(d-96)*.02;dx/=d;dy/=d;l.s.vx+=dx*f;l.s.vy+=dy*f;l.t.vx-=dx*f;l.t.vy-=dy*f;});
            nodes.forEach(n=>{n.vx+=(CX-n.x)*.004;n.vy+=(CY-n.y)*.004;if(n.fx!=null){n.x=n.fx;n.y=n.fy;n.vx=n.vy=0;}else{n.vx*=.86;n.vy*=.86;n.x+=n.vx;n.y+=n.vy;}});
            render(); this.raf=requestAnimationFrame(tick);
        };
        this.startDrag=(e,n)=>{e.stopPropagation();this.dragN=n;this.moved=false;n.fx=n.x;n.fy=n.y;svg.setPointerCapture(e.pointerId);};
        svg.addEventListener('pointerdown',e=>{if(this.dragN)return;this.panning=true;this.px=e.clientX;this.py=e.clientY;svg.addClass('drag');});
        svg.addEventListener('pointermove',e=>{if(this.dragN){this.moved=true;const p=toWorld(e.clientX,e.clientY);this.dragN.fx=p.x;this.dragN.fy=p.y;}else if(this.panning){tx+=e.clientX-this.px;ty+=e.clientY-this.py;this.px=e.clientX;this.py=e.clientY;applyView();}});
        window.addEventListener('pointerup',()=>{if(this.dragN){this.dragN.fx=this.dragN.fy=null;this.dragN=null;setTimeout(()=>this.moved=false,0);}this.panning=false;svg.removeClass('drag');});
        svg.addEventListener('wheel',e=>{e.preventDefault();const f=e.deltaY<0?1.1:1/1.1;const w=toWorld(e.clientX,e.clientY);scale*=f;tx=e.clientX-w.x*scale;ty=e.clientY-w.y*scale;applyView();},{passive:false});
        const fit=()=>{const W=host.clientWidth||800,H=host.clientHeight||600;scale=Math.min(W,H)/900;tx=W/2-CX*scale;ty=H/2-CY*scale;applyView();};
        this.registerEvent(this.app.workspace.on('resize',fit));
        requestAnimationFrame(()=>{fit();this.paint();render();tick();});
    }
}

class Achievements {
    constructor(plugin){ this.plugin=plugin; this.app=plugin.app; this.unlocked={}; this.queue=[]; this.busy=false; }

    async load(){
        await this.readStore();
        this.styleEl=document.head.createEl('style',{text:CSS});
        this.fx=document.body.createDiv('hra-fx');
        this.wrap=document.body.createDiv('hra-wrap');
        this.plugin.registerView(VIEW_TYPE, leaf=>new AchievementGraphView(leaf,this));
        this.plugin.addRibbonIcon('trophy','Achievement graph',()=>this.openGraph());
        this.plugin.addCommand({id:'open-achievement-graph',name:'Open achievement graph',callback:()=>this.openGraph()});
        this.plugin.addCommand({id:'recheck-achievements',name:'Re-check achievements now',callback:async()=>{try{const s=this.plugin.buildAchievementSnapshot?await this.plugin.buildAchievementSnapshot():{};await this.evaluate(s);}catch(e){console.error('[HabitRadar] achievement recheck failed:',e);new Notice('Habit Radar: could not re-check achievements. See the developer console for details.');}}});
        ['create','modify','delete','rename'].forEach(event=>{
            this.plugin.registerEvent(this.app.vault.on(event,()=>{
                this._vaultSnapshot=null;
                clearTimeout(this._vaultEvalTimer);
                this._vaultEvalTimer=window.setTimeout(()=>this.plugin._evaluateAchievements?.(),250);
            }));
        });
    }
    unload(){
        clearTimeout(this._vaultEvalTimer);
        this.app.workspace.detachLeavesOfType(VIEW_TYPE);
        if(this.styleEl)this.styleEl.remove();
        if(this.fx)this.fx.remove();
        if(this.wrap)this.wrap.remove();
        if(this.audio){try{this.audio.close();}catch(error){console.error('[HabitRadar] unable to close achievement audio context:',error);}}
    }

    async readStore(){
        const runState=this.plugin.runState;
        const persisted=runState.achievementUnlocks;
        if(persisted!=null&&(typeof persisted!=='object'||Array.isArray(persisted))){
            throw new Error('Invalid achievement unlock data in plugin settings.');
        }
        const combined={...(persisted||{})};
        const adapter=this.app.vault.adapter;
        const legacyPath=`${this.plugin.manifest.dir || this.plugin.manifest.id}/achievements.json`;
        if(await adapter.exists(legacyPath)){
            const parsed=JSON.parse(await adapter.read(legacyPath));
            if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)
                ||!parsed.unlocked||typeof parsed.unlocked!=='object'||Array.isArray(parsed.unlocked)){
                throw new Error('Invalid legacy achievement store shape.');
            }
            Object.assign(combined,parsed.unlocked);
        }
        const known=new Set(REGISTRY.map(a=>a.id));
        this.unlocked=Object.fromEntries(Object.entries(combined)
            .filter(([id,value])=>known.has(id)&&!!value));
        if(JSON.stringify(runState.achievementUnlocks||{})!==JSON.stringify(this.unlocked)){
            runState.achievementUnlocks=this.unlocked;
            await this.plugin._saveAll();
        }
    }
    async writeStore(){
        this.plugin.runState.achievementUnlocks=this.unlocked;
        await this.plugin._saveAll();
    }
    isUnlocked(id){ return !!this.unlocked[id]; }
    refreshViews(){ this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l=>l.view.refresh&&l.view.refresh()); }

    async openGraph(){
        const w=this.app.workspace; let leaf=w.getLeavesOfType(VIEW_TYPE)[0];
        if(!leaf){ leaf=w.getLeaf(true); await leaf.setViewState({type:VIEW_TYPE,active:true}); }
        w.revealLeaf(leaf);
    }

    readVault(){
        if(!this._vaultSnapshot){
            this._vaultSnapshot=this._readVaultSnapshot().catch(error=>{
                this._vaultSnapshot=null;
                throw error;
            });
        }
        return this._vaultSnapshot;
    }
    async _readVaultSnapshot(){
        const md=this.app.vault.getMarkdownFiles(), cache=this.app.metadataCache;
        let links=0,words=0,reflectionNotes=0;
        const contents=await Promise.all(md.map(file=>this.app.vault.cachedRead(file)));
        md.forEach((file,index)=>{
            const metadata=cache.getFileCache(file);
            if(metadata?.links)links+=metadata.links.length;
            const frontmatterEnd=metadata?.frontmatterPosition?.end?.offset;
            const body=Number.isInteger(frontmatterEnd)?contents[index].slice(frontmatterEnd):contents[index];
            words+=body.match(/\S+/g)?.length||0;
            const frontmatter=metadata?.frontmatter;
            const habitReference=frontmatter?.habit;
            const references=Array.isArray(habitReference) ? habitReference : [habitReference];
            const linksToHabits=references.some(reference=>{
                if(typeof reference!=='string')return false;
                const target=reference.replace(/^\[\[/,'').replace(/\]\]$/,'').split('|')[0].trim();
                const resolved=this.app.metadataCache.getFirstLinkpathDest(target,file.path);
                const habitFolder=this.plugin.settings.habitFolder.replace(/\/+$/,'');
                return !!resolved && (!habitFolder || resolved.path.startsWith(`${habitFolder}/`));
            });
            if(frontmatter?.habitReflection===true&&linksToHabits)reflectionNotes++;
        });
        return {
            notes:md.length,
            links,
            words,
            dailyNoteStreak:this.dailyNoteStreak(md),
            reflectionNotes,
        };
    }
    dailyNoteStreak(md){
        const folder=(this.plugin.settings.dailyNoteFolder||'').replace(/\/+$/,'');
        const prefix=folder?`${folder}/`:'';
        const format=this.plugin.settings.dailyNoteFormat||'YYYY-MM-DD';
        const set=new Set(md.filter(file=>file.path.startsWith(prefix))
            .map(file=>moment(file.basename,format,true))
            .filter(date=>date.isValid()).map(date=>date.format('YYYY-MM-DD')));
        let streak=0;
        let day=hrNow().startOf('day');
        const today=day.format('YYYY-MM-DD');
        if(!set.has(today))day.subtract(1,'day');
        for(;;){
            const key=day.format('YYYY-MM-DD');
            if(!set.has(key))break;
            streak++;
            day.subtract(1,'day');
        }
        return streak;
    }

    _match(a,s,v){ return a.id==='completionist'?REGISTRY.every(x=>x.id==='completionist'||this.isUnlocked(x.id)):(a.check?!!a.check(s,v):false); }

    async evaluate(s,v){
        s=s||{}; v=v||await this.readVault(); const now=[];
        for(const a of REGISTRY){
            if(this.isUnlocked(a.id))continue;
            if(a.requires.length&&!a.requires.every(r=>this.isUnlocked(r)))continue;
            if(this._match(a,s,v)){ this.unlocked[a.id]=Date.now(); now.push(a); }
        }
        if(now.length){
            try{await this.writeStore();}
            catch(error){now.forEach(a=>delete this.unlocked[a.id]);throw error;}
            this.refreshViews(); now.forEach(a=>this.enqueue(a));
        }
        return now;
    }

    async backfill(s,v){
        s=s||{}; v=v||await this.readVault(); let changed=false, pass=true;
        const previous={...this.unlocked};
        while(pass){ pass=false;
            for(const a of REGISTRY){
                if(this.isUnlocked(a.id))continue;
                if(a.requires.length&&!a.requires.every(r=>this.isUnlocked(r)))continue;
                if(this._match(a,s,v)){ this.unlocked[a.id]=Date.now(); changed=true; pass=true; }
            }
        }
        if(changed){
            try{await this.writeStore();}
            catch(error){this.unlocked=previous;throw error;}
        }
        this.refreshViews();
    }

    enqueue(a){ this.queue.push(a); if(!this.busy) this.next(); }
    next(){ const a=this.queue.shift(); if(!a){this.busy=false;return;} this.busy=true; this.toast(a); setTimeout(()=>this.next(),900); }

    notify(title, description, undo = null) {
        const el = document.createElement('div');
        el.className = 'hra-toast hra-toast-checkin in';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.style.setProperty('--rc', COL.common);
        el.style.setProperty('--rc-glow', hexA(COL.common, .35));
        const icon = document.createElement('div');
        icon.className = 'hra-ico hra-ico-checkin';
        icon.textContent = '✓';
        const text = document.createElement('div');
        text.className = 'hra-txt';
        [['hra-kicker', 'Check-in saved'], ['hra-name', title], ['hra-desc', description]]
            .forEach(([className, content]) => {
                const line = document.createElement('div');
                line.className = className;
                line.textContent = content;
                text.appendChild(line);
            });
        el.append(icon, text);
        const dismiss = () => {
            if (!el.isConnected || el.classList.contains('out')) return;
            el.classList.remove('in');
            el.classList.add('out');
            window.setTimeout(() => el.remove(), 360);
        };
        if (undo) {
            const button = document.createElement('button');
            button.className = 'hra-undo';
            button.textContent = 'Undo';
            button.addEventListener('click', () => {
                dismiss();
                Promise.resolve().then(undo).catch(error => {
                    console.error('[HabitRadar] undo failed:', error);
                    new Notice('Habit Radar: could not undo the check-in.');
                });
            }, { once: true });
            el.appendChild(button);
        }
        this.wrap.appendChild(el);
        window.setTimeout(dismiss, undo ? 6000 : 4200);
    }

    toast(a){
        const col=COL[a.rarity], intensity=INT[a.rarity];
        const el=document.createElement('div'); el.className='hra-toast in';
        el.style.setProperty('--rc',col); el.style.setProperty('--rc-glow',hexA(col,.5));
        el.innerHTML=`<div class="hra-ico">${ICON[a.rarity]}</div><div class="hra-txt"><div class="hra-kicker">${KICK[a.rarity]}</div><div class="hra-name">${a.label}</div><div class="hra-desc">${a.desc}</div></div>`;
        this.wrap.appendChild(el);
        if(SOUND) this.sound(intensity);
        if(MOTION) this.wave(el,col,intensity);
        setTimeout(()=>{el.classList.remove('in');el.classList.add('out');setTimeout(()=>el.remove(),360);},4800);
    }

    wave(el,col,intensity){
        const wr=this.wrap.getBoundingClientRect();
        const cx=wr.left+el.offsetLeft+el.offsetWidth/2, cy=wr.top+el.offsetTop+el.offsetHeight/2;
        let far=0; [[0,0],[innerWidth,0],[0,innerHeight],[innerWidth,innerHeight]].forEach(([x,y])=>{far=Math.max(far,Math.hypot(x-cx,y-cy));});
        const dia=(far+60)*2;
        const w=document.createElement('div'); w.className='hra-wave'; w.style.left=cx+'px'; w.style.top=cy+'px';
        w.style.background=`radial-gradient(circle, ${hexA(col,0)} 54%, ${hexA(col,.22)} 61%, rgba(255,255,255,.36) 68%, ${hexA(col,.26)} 75%, ${hexA(col,0)} 80%)`;
        this.fx.appendChild(w);
        const dur=1100+intensity*120;
        w.animate([{width:'0px',height:'0px',opacity:0},{opacity:1,offset:.1},{opacity:.9,offset:.85},{width:dia+'px',height:dia+'px',opacity:0}],{duration:dur,easing:'cubic-bezier(.22,.7,.3,1)'}).onfinish=()=>w.remove();
    }

    ac(){
        if(!this.audio){
            const A=new (window.AudioContext||window.webkitAudioContext)();
            A.reverb=A.createConvolver(); A.reverb.buffer=impulse(A,3.0,2.2);
            A.wet=A.createGain(); A.wet.gain.value=.4;
            A.comp=A.createDynamicsCompressor(); A.comp.threshold.value=-14; A.comp.knee.value=22; A.comp.ratio.value=4; A.comp.attack.value=.003; A.comp.release.value=.25;
            A.master=A.createGain(); A.master.gain.value=.5;
            A.master.connect(A.comp); A.master.connect(A.reverb); A.reverb.connect(A.wet).connect(A.comp); A.comp.connect(A.destination);
            this.audio=A;
        }
        if(this.audio.state==='suspended') this.audio.resume();
        return this.audio;
    }
    sound(intensity){
        const ac=this.ac(), t=ac.currentTime+.02;
        tone(ac,NOTE.C2,t,2.6,.22,'triangle'); tone(ac,NOTE.C3,t,2.2,.12,'sine');
        [NOTE.C4,NOTE.E4,NOTE.G4,NOTE.C5].forEach(f=>bell(ac,f,t,2.4,.15)); bell(ac,NOTE.C6,t,2.0,.1);
        noise(ac,t,.55,.16,3200);
        bell(ac,NOTE.G5,t+.14,1.4,.14); bell(ac,NOTE.C6,t+.22,1.4,.14);
        if(intensity>=1) bell(ac,NOTE.E6,t+.30,1.3,.13);
        if(intensity>=2) bell(ac,NOTE.G6,t+.38,1.2,.12);
        if(intensity>=3){ bell(ac,NOTE.C7,t+.46,1.2,.11); noise(ac,t+.02,.9,.07,7000); }
    }
}


module.exports = HabitRadarPlugin;