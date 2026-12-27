'use strict';

const { Plugin, PluginSettingTab, Setting, ItemView, Platform, Notice, Modal, FuzzySuggestModal, TFile, Menu, moment, normalizePath } = require('obsidian');

function hrNow() { return moment(); }

/* ── Constants ─────────────────────────────────────────────── */
const VIEW_TYPE_DASHBOARD  = 'habit-dashboard-view';
const VIEW_TYPE_PROGRESS   = 'habit-progress-view';
const DATE_FMT             = 'YYYY-MM-DD';
const SLOT_BUFFER_MINS     = 5;   // grace window around a slot's edges
const SLOT_EXPAND_MINS     = 10;  // how early a card expands before a slot starts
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
const RETIRED_FM_KEYS = ['timesToday', 'subExternal', 'penaltyStreak', 'streakSchedule', 'totalChecks', 'xpTodayPeriod'];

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
    termBreakManual: false,
    termBreakRanges: '',
    termBreakColor: '#2a9d8f',
    pythonScriptPath: '',
    pythonExecutable: 'python3',
    remindersEnabled: true,
    atRiskWarningsEnabled: true,
    atRiskLeadMins: 30,
    openDashboardOnStartup: false,
    reflectionFolder: 'Reflections',
    reviewFolder: 'Reviews',
    weeklyReviewReminder: true,
    includeJournalInReview: true,
    requireMorningLine: true,
};

/* ── Required frontmatter defaults ──────────────────────────── */
// Compactable defaults are supplied in memory instead of written to the note.
const REQUIRED_FM = {
    title:              null,   // filled from file.basename if missing
    icon:               '❓',
    target:             [0,1,2,3,4,5,6],
    xp:                 0,
    slotsDoneToday:     [],
    // Streak counters are updated incrementally.
    streakCurrent:      0,
    streakBest:         0,
    lastCompletedDate:  null,
    totalCompletions:   0,
    verifiedChecks:     0,
};
const COMPACTABLE_FM_DEFAULTS = {
    icon:               '❓',
    target:             [0,1,2,3,4,5,6],
    xp:                 0,
    slotsDoneToday:     [],
    streakCurrent:      0,
    streakBest:         0,
    lastCompletedDate:  null,
    totalCompletions:   0,
    verifiedChecks:     0,
};
// Bitmap fields need a date-dependent default and are handled in ensureHabitFormat.

function normalizeVaultPath(path) {
    const trimmed = String(path || '').trim().replace(/^\/+|\/+$/g, '');
    return trimmed ? normalizePath(trimmed) : '';
}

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
const MONTHLY_CARRYOVER = 0.1;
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

// `schedule` is a weekday array or a predicate taking a moment.
function scheduledOn(schedule, m) {
    return typeof schedule === 'function' ? schedule(m) : schedule.includes(m.day());
}

// Find the previous scheduled date. The lookback spans a long term break.
function previousScheduledDate(dateStr, activeDays, lookback = 60) {
    let cursor = moment(dateStr, DATE_FMT).subtract(1, 'day');
    for (let i = 0; i < lookback; i++) {
        if (scheduledOn(activeDays, cursor)) return cursor.format(DATE_FMT);
        cursor.subtract(1, 'day');
    }
    return null;
}

// One missed scheduled day is forgiven if the next is done ("never miss twice"),
// at most once per GRACE_WINDOW scheduled days.
const GRACE_WINDOW = 7;

function graceAvailable(graceUsed, missedDay, activeDays) {
    if (!graceUsed || !missedDay) return true;
    let count = 0;
    const cursor = moment(missedDay, DATE_FMT);
    const used = moment(graceUsed, DATE_FMT);
    for (let i = 0; i < 400 && cursor.isAfter(used, 'day'); i++) {
        if (scheduledOn(activeDays, cursor)) count++;
        if (count >= GRACE_WINDOW) return true;
        cursor.subtract(1, 'day');
    }
    return false;
}

// The day that would be forgiven if the streak is to survive today, or null.
function graceGap(lastCompletedDate, activeDays, todayKey, graceUsed) {
    if (!lastCompletedDate) return null;
    const prev = previousScheduledDate(todayKey, activeDays);
    if (!prev || lastCompletedDate === prev) return null;
    if (lastCompletedDate !== previousScheduledDate(prev, activeDays)) return null;
    return graceAvailable(graceUsed, prev, activeDays) ? prev : null;
}

// Display a streak only through today or the previous scheduled day, or one
// forgiven day earlier.
function currentStreakDisplay(streakCurrent, lastCompletedDate, activeDays, todayKey, graceUsed = null) {
    if (!streakCurrent || !lastCompletedDate) return 0;
    if (lastCompletedDate === todayKey) return streakCurrent;
    if (lastCompletedDate === previousScheduledDate(todayKey, activeDays)) return streakCurrent;
    return graceGap(lastCompletedDate, activeDays, todayKey, graceUsed) ? streakCurrent : 0;
}

// Update the streak when all of today's slots are complete.
function bumpStreakOnComplete(state, activeDays, todayKey) {
    if (state.lastCompletedDate === todayKey) return; // already counted today
    const prevScheduled = previousScheduledDate(todayKey, activeDays);
    const forgiven = graceGap(state.lastCompletedDate, activeDays, todayKey, state.graceUsed);
    if (state.lastCompletedDate === prevScheduled) state.streakCurrent += 1;
    else if (forgiven && state.streakCurrent > 0) {
        state.streakCurrent += 1;
        state.graceUsed = forgiven;
        state.graceRestored = true;
    } else state.streakCurrent = 1;
    state.lastCompletedDate  = todayKey;
    state.streakBest         = Math.max(state.streakBest || 0, state.streakCurrent);
    state.totalCompletions   = (state.totalCompletions || 0) + 1;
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

const isShortSlotId = id => /^[a-z0-9]{1,6}$/.test(String(id || ''));

// A short ID from the name's initials ("Morning read" → "mr"), unique within one habit.
function shortSlotId(name, used) {
    const words = String(name || '').toLowerCase().normalize('NFKD').match(/[a-z0-9]+/g) || [];
    const base = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || 's').slice(0, 2)).slice(0, 4);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}${n}`;
    used.add(id);
    return id;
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
        const scheduled = habits.filter(h => habitScheduledOn(h, moment(dateStr, DATE_FMT)));
        if (!scheduled.length) return null;
        const done = completedMap[dateStr] ?? new Set();
        return scheduled.filter(h => done.has(h.file.basename)).length / scheduled.length;
    };

    let streak = 0;
    let cursor = hrNow().startOf('day');
    if (fractionDoneOn(cursor.format(DATE_FMT)) === 1) { streak++; cursor.subtract(1,'day'); }
    else cursor.subtract(1,'day');
    for (let i = 0; i < BITMAP_WINDOW_DAYS; i++) {
        if (!habits.some(h => habitScheduledOn(h, cursor))) { cursor.subtract(1,'day'); continue; }
        if (fractionDoneOn(cursor.format(DATE_FMT)) === 1) { streak++; cursor.subtract(1,'day'); }
        else break;
    }
    return { streak, fractionDoneOn };
}

function pooledLevel(habits, xpKey, levelKey) {
    let totalXP = 0;
    for (const h of habits) totalXP += totalXp(h[levelKey], h[xpKey]);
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
        if (typeof entry === 'string') {
            const line = entry.trim().match(/^(\d{4}-\d{2})\s+(?:lv\s*(\d+)\s+)?([\d.]+)\s*xp$/i);
            entry = line && { month: line[1], ...readXp({ level: line[2], xp: line[3] }) };
        }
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

/* ── Term break ─────────────────────────────────────────────── */
// Synced from settings and run state by the plugin.
const _termBreak = { manual: false, ranges: [], dates: new Set() };

function parseBreakRanges(text) {
    const date = '(\\d{4}-\\d{2}-\\d{2})';
    const pattern = new RegExp(`^${date}(?:\\s*(?:to|–|—|→|-)\\s*${date})?$`);
    const ranges = [], invalid = [];
    String(text || '').split('\n').map(line => line.trim()).filter(Boolean).forEach(line => {
        const m = line.match(pattern);
        const start = m && moment(m[1], DATE_FMT, true);
        const end = m && moment(m[2] || m[1], DATE_FMT, true);
        if (!m || !start.isValid() || !end.isValid() || end.isBefore(start)) invalid.push(line);
        else ranges.push({ start: m[1], end: m[2] || m[1] });
    });
    return { ranges, invalid };
}

function breakRangeFor(dateKey) {
    return _termBreak.ranges.find(range => dateKey >= range.start && dateKey <= range.end) || null;
}

function isTermBreakOn(dateKey = hrNow().format(DATE_FMT)) {
    if (breakRangeFor(dateKey)) return true;
    return dateKey === hrNow().format(DATE_FMT) ? _termBreak.manual : _termBreak.dates.has(dateKey);
}

// Sub-habit mode: 'term', 'break', or '' for both.
function normalizeSlotMode(value) {
    return value === 'term' || value === 'break' ? value : '';
}

function slotModeActive(mode, onBreak) {
    return !mode || mode === (onBreak ? 'break' : 'term');
}

// Whether a habit has any sub-habit due on a given day (weekday and term/break mode).
function habitScheduledOn(h, m) {
    if (!h.activeDays.includes(m.day())) return false;
    const onBreak = isTermBreakOn(m.format(DATE_FMT));
    return h.slotRecords.some(record => record.days.includes(m.day()) && slotModeActive(record.mode, onBreak));
}

function completionOn(habits, day) {
    const key = day.format(DATE_FMT);
    const scheduled = habits.filter(habit => habitScheduledOn(habit, day));
    const completed = scheduled.filter(habit => habit.instanceSet.has(key)).length;
    return {
        scheduled: scheduled.length,
        completed,
        percent: scheduled.length ? Math.round(completed / scheduled.length * 100) : 0,
    };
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
        const scheduled = habits.filter(h => habitScheduledOn(h, day)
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
    const text = String(value ?? '').trim().toLowerCase();
    if (text === 'weekdays') return [1, 2, 3, 4, 5];
    if (text === 'weekends') return [0, 6];
    const named = text.split(/[\s,]+/).map(name => WEEK_DAY_LABELS.findIndex(label => label.toLowerCase() === name.slice(0, 3)));
    const days = WEEK_DAYS.filter(day => named.includes(day));
    return days.length ? days : [...WEEK_DAYS];
}

/* ── Compact note format ────────────────────────────────────── */
// Days as one readable line: weekdays, weekends, or "Mon, Wed".
function compactDays(days) {
    if (!days.length) return [];
    const key = days.join('');
    if (key === '12345') return 'weekdays';
    if (key === '06') return 'weekends';
    return days.map(day => WEEK_DAY_LABELS[day]).join(', ');
}

// The only writer of subHabits entries; defaults are left out.
function compactSlot(record) {
    const time = String(record.time ?? '').trim();
    return {
        id: record.id,
        name: record.name,
        ...(time && time.toLowerCase() !== 'any' ? { time: record.time } : {}),
        ...(record.days.length < WEEK_DAYS.length ? { days: compactDays(record.days) } : {}),
        ...(record.action ? { action: record.action } : {}),
        ...(record.dependsOn ? { dependsOn: record.dependsOn } : {}),
        ...(record.mode ? { mode: record.mode } : {}),
        ...(record.cue ? { cue: record.cue } : {}),
        ...(record.min ? { min: record.min } : {}),
    };
}

// One line per sub-habit, e.g. "Read | 07:30 | weekdays | term | cue: after coffee | 2min: 1 page | #slot-a1".
// The name always comes first; "|" inside a value is written as "\|".
const SLOT_KEYS = { cue: 'cue', '2min': 'min', tap: 'action', after: 'dependsOn' };
const escapeSlotText = value => String(value ?? '').replace(/\|/g, '\\|');

function serializeSlot(slot) {
    const parts = [escapeSlotText(slot.name)];
    if (slot.time) parts.push(slot.time);
    if (slot.days?.length) parts.push(slot.days);
    if (slot.mode) parts.push(slot.mode);
    for (const [key, field] of Object.entries(SLOT_KEYS)) {
        if (slot[field]) parts.push(`${key}: ${escapeSlotText(slot[field])}`);
    }
    parts.push(`#${slot.id}`);
    return parts.join(' | ');
}

function isSlotLine(text) {
    return typeof text === 'string' && /(^|[^\\])\|/.test(text);
}

function parseSlotLine(text) {
    const [name, ...segments] = text.split(/\s*(?<!\\)\|\s*/).map(part => part.replace(/\\\|/g, '|').trim());
    const record = { id: '', name, time: 'any', days: [...WEEK_DAYS], action: '', dependsOn: '', mode: '', cue: '', min: '' };
    for (const segment of segments) {
        const keyed = segment.match(/^(cue|2min|tap|after):\s*(.*)$/i);
        if (/^#\S+$/.test(segment)) record.id = segment.slice(1);
        else if (keyed) record[SLOT_KEYS[keyed[1].toLowerCase()]] = keyed[2].trim();
        else if (/^(term|break)$/i.test(segment)) record.mode = segment.toLowerCase();
        else if (/^(any|chain|\d{1,2}:\d{2}(\s*-\s*\d{1,2}:\d{2})?)$/i.test(segment)) record.time = segment.toLowerCase().replace(/\s+/g, '');
        else if (segment) record.days = normalizeSlotDays(segment);
    }
    return record;
}

function compactMonthlyHistory(history) {
    return normalizeMonthlyHistory(history).map(({ month, level, xp }) => `${month} ${roundXp(totalXp(level, xp))}xp`);
}

// Drop empty bytes from both ends. An empty bitmap stays as one zero byte, because
// a missing one would be restored from the backup.
function trimBitmap(hex, epoch) {
    if (typeof hex !== 'string' || !hex || !epoch || !moment(epoch, DATE_FMT).isValid()) {
        return { bitmapEpoch: epoch, completionBitmap: hex };
    }
    const bytes = hexToBytes(hex);
    const first = bytes.findIndex(byte => byte !== 0);
    if (first < 0) return { bitmapEpoch: epoch, completionBitmap: '00' };
    let end = bytes.length;
    while (bytes[end - 1] === 0) end--;
    return {
        bitmapEpoch: moment(epoch, DATE_FMT).add(first * 8, 'days').format(DATE_FMT),
        completionBitmap: bytesToHex(bytes.slice(first, end)),
    };
}

// Shorten tracking properties in place; running it again changes nothing.
function compactHabitFrontmatter(f) {
    if (Array.isArray(f.target) && WEEK_DAYS.every(day => f.target.map(Number).includes(day))) delete f.target;
    if (!f.graceUsed) delete f.graceUsed;
    packXp(f);
    if (!f.identity) delete f.identity;
    if ('monthlyHistory' in f) {
        const history = compactMonthlyHistory(f.monthlyHistory);
        if (history.length) f.monthlyHistory = history;
        else delete f.monthlyHistory;
    }
    if (f.completionBitmap && f.bitmapEpoch) {
        Object.assign(f, trimBitmap(f.completionBitmap, f.bitmapEpoch));
    }
    // A non-negotiable penalty only ever reverses today's or yesterday's XP.
    const earned = Number(f.xpToday);
    const yesterday = hrNow().subtract(1, 'day').format(DATE_FMT);
    if (earned > 0 && f.xpTodayDate && String(f.xpTodayDate) >= yesterday) {
        f.xpToday = Math.round(earned * 1000) / 1000;
    } else {
        delete f.xpToday;
        delete f.xpTodayDate;
    }
}

function slotRecords(fm) {
    const source = Array.isArray(fm.subHabits) ? fm.subHabits : [];
    const hasCompactStrings = fm.plannedTime == null && source.some(item =>
        typeof item === 'string' && (/@/.test(item) || /\[(weekdays|weekends)]\s*$/i.test(item)));
    const hasLegacyMetadata = Array.isArray(fm.slotIds) || Array.isArray(fm.subAction)
        || Array.isArray(fm.subDependsOn) || Array.isArray(fm.subHabitDays);
    if (source.some(item => item && typeof item === 'object' && !Array.isArray(item))
        || hasCompactStrings
        || source.some(isSlotLine)
        || (fm.plannedTime == null && !hasLegacyMetadata && source.length)) {
        return source.map((sourceItem, index) => {
            if (isSlotLine(sourceItem)) {
                const record = parseSlotLine(sourceItem);
                return { ...record, mode: normalizeSlotMode(record.mode), origin: index };
            }
            if (typeof sourceItem === 'string') {
                const mode = sourceItem.match(/\s+\[(weekdays|weekends)]\s*$/i)?.[1]?.toLowerCase() || 'all';
                const withoutMode = sourceItem.replace(/\s+\[(weekdays|weekends)]\s*$/i, '');
                const at = withoutMode.lastIndexOf('@');
                return {
                    id: '', name: (at < 0 ? withoutMode : withoutMode.slice(0, at)).trim(),
                    time: at < 0 ? 'any' : withoutMode.slice(at + 1).trim(),
                    days: normalizeSlotDays(mode), action: '', dependsOn: '', mode: '', cue: '', min: '', origin: index,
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
                mode: normalizeSlotMode(item.mode),
                cue: String(item.cue ?? '').trim(),
                min: String(item.min ?? '').trim(),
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
        mode: '',
        cue: '',
        min: '',
        origin: index,
    }));
}

function parseSlots(fm, dateKey = hrNow().format(DATE_FMT), includeAllDays = false) {
    const day = moment(dateKey, DATE_FMT).day();
    const onBreak = isTermBreakOn(dateKey);
    const slots = slotRecords(fm)
        .filter(record => includeAllDays || (record.days.includes(day) && slotModeActive(record.mode, onBreak)))
        .map(record => {
            const s = String(record.time ?? 'any').trim().toLowerCase();
            const name = record.name;
            const m = {
                id: record.id,
                action: record.action,
                dependsOn: record.dependsOn,
                days: record.days,
                mode: record.mode,
                cue: record.cue || '',
                min: record.min || '',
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

function spawnXPToast(anchorEl, text, color = 'var(--hr-accent)') {
    const host = anchorEl?.closest?.('.habit-xp-toast-host');
    if (host) {
        const t = document.createElement('span');
        Object.assign(t, { className: 'habit-xp-toast-inline', textContent: text });
        t.style.color = color;
        host.appendChild(t);
        setTimeout(() => t.classList.add('fade'), 500);
        setTimeout(() => t.remove(), 1400);
    }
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
    let live = null;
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
                if (key === 'title') continue;
                missing[key] = key === 'xp' && fromBackup ? roundXp(totalXp(readXp(backup).level, readXp(backup).xp))
                    : (fromBackup ? backup[key] : def);
            }
        }
        const missingToPersist = Object.fromEntries(Object.entries(missing).filter(([key, value]) =>
            !(key in COMPACTABLE_FM_DEFAULTS)
            || JSON.stringify(value) !== JSON.stringify(COMPACTABLE_FM_DEFAULTS[key])));
        if (Object.keys(missingToPersist).length) Object.assign(f, missingToPersist);

        if (!f.bitmapEpoch && backup?.bitmapEpoch) { f.bitmapEpoch = backup.bitmapEpoch; }
        if (!f.completionBitmap && backup?.completionBitmap) { f.completionBitmap = backup.completionBitmap; }
        let monthlyHistory = normalizeMonthlyHistory(f.monthlyHistory ?? backup?.monthlyHistory);
        const currentMonth = hrNow().format('YYYY-MM');
        if (f.monthlyPeriod && f.monthlyPeriod !== currentMonth
            && /^\d{4}-\d{2}$/.test(f.monthlyPeriod)) {
            monthlyHistory = normalizeMonthlyHistory([
                ...monthlyHistory,
                { month: f.monthlyPeriod, ...readXp(f, 'monthlyXp', 'monthlyLevel') },
            ]);
        }
        if (monthlyHistory.length && JSON.stringify(monthlyHistory) !== JSON.stringify(f.monthlyHistory)) {
            f.monthlyHistory = monthlyHistory;
        } else if (!monthlyHistory.length && 'monthlyHistory' in f) {
            delete f.monthlyHistory;
        }

        for (const [key, defaultValue] of Object.entries(COMPACTABLE_FM_DEFAULTS)) {
            if (key in f && JSON.stringify(f[key]) === JSON.stringify(defaultValue)) {
                delete f[key];
            }
        }
        const todayKey = hrNow().format(DATE_FMT);
        if (typeof f.timesTodayDate === 'string'
            && /^\d{4}-\d{2}-\d{2}$/.test(f.timesTodayDate)
            && f.timesTodayDate < todayKey) {
            delete f.slotsDoneToday;
            delete f.timesTodayDate;
        }

        const legacyFields = ['plannedTime', 'subAction', 'slotIds', 'subDependsOn', 'subHabitDays'];
        const hasLegacyFields = legacyFields.some(key => key in f);
        const records = slotRecords(f);
        const oldSlots = parseSlots(f, hrNow().format(DATE_FMT), true).slots;
        const usedIds = new Set(records.map(record => record.id).filter(isShortSlotId));
        const seen = new Set();
        const normalized = records.map(record => {
            let id = record.id;
            if (!id || seen.has(id)) id = shortSlotId(record.name, usedIds);
            seen.add(id);
            usedIds.add(id);
            return serializeSlot(compactSlot({ ...record, id }));
        });
        const ids = [...seen];
        const isCanonical = Array.isArray(f.subHabits)
            && f.subHabits.every(isSlotLine)
            && !hasLegacyFields;
        if (!isCanonical || JSON.stringify(normalized) !== JSON.stringify(f.subHabits)) {
            const keyMap = new Map();
            oldSlots.forEach((slot, index) => {
                const id = ids[index];
                if (!id) return;
                keyMap.set(slot.id, id);
                keyMap.set(slot.raw ?? `${slot.type}${index}`, id);
            });
            if (Array.isArray(f.slotsDoneToday)) {
                f.slotsDoneToday = [...new Set(f.slotsDoneToday.map(key => keyMap.get(key) ?? key))];
            }
            f.subHabits = normalized;
            for (const key of legacyFields) delete f[key];
        }

        for (const key of RETIRED_FM_KEYS) {
            if (key in f) delete f[key];
        }
        if ('complete_instances' in f) delete f.complete_instances;
        if (String(f.title ?? '') === basename) delete f.title;
        compactHabitFrontmatter(f);
        live = { ...f };
    });

    // The metadata cache can be empty or behind, so continue with what is in the note.
    if (ok && live) {
        for (const key of Object.keys(fm)) delete fm[key];
        Object.assign(fm, live);
    }
    fillHabitDefaults(fm, basename, backup);
}

const _formatCheckedStamps = new Map();

function fillHabitDefaults(fm, basename, backup) {
    for (const [key, def] of Object.entries(REQUIRED_FM)) {
        if (fm[key] !== undefined && fm[key] !== null) continue;
        const fromBackup = backup && backup[key] !== undefined && backup[key] !== null;
        fm[key] = key === 'title' ? basename
            : key === 'xp' && fromBackup ? roundXp(totalXp(readXp(backup).level, readXp(backup).xp))
                : fromBackup ? backup[key] : def;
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
    const records = slotRecords(fm);
    const schedule = m => habitScheduledOn({ activeDays, slotRecords: records }, m);

    // The bitmap is read-only here; it only feeds history displays.
    const bitmapHex   = fm.completionBitmap || '';
    const bitmapEpoch = fm.bitmapEpoch || null;
    const instanceSet = bitmapToSet(bitmapHex, bitmapEpoch);
    const instances   = [...instanceSet];

    // XP and streak counters are updated incrementally at check-in time.
    const { level, xp } = readXp(fm);

    let streakCurrent = Number(fm.streakCurrent);
    if (!Number.isFinite(streakCurrent) || streakCurrent < 0) streakCurrent = 0;
    let streakBest = Number(fm.streakBest);
    if (!Number.isFinite(streakBest) || streakBest < 0) streakBest = 0;
    const lastCompletedDate = fm.lastCompletedDate ?? null;
    const graceUsed = typeof fm.graceUsed === 'string' ? fm.graceUsed : null;
    let totalCompletions = Number(fm.totalCompletions);
    if (!Number.isFinite(totalCompletions) || totalCompletions < 0) totalCompletions = 0;
    let verifiedChecks = Number(fm.verifiedChecks);
    if (!Number.isFinite(verifiedChecks) || verifiedChecks < 0) verifiedChecks = 0;

    // Monthly XP resets by period stamp; penalties never affect lifetime XP.
    const monthKey = moment(today, DATE_FMT).format('YYYY-MM');
    const monthCurrent = fm.monthlyPeriod === monthKey;
    let { level: monthlyLevel, xp: monthlyXp } = monthCurrent ? readXp(fm, 'monthlyXp', 'monthlyLevel') : { level: 1, xp: 0 };
    // A new month starts with a share of the XP earned in the month just ended.
    const previousMonth = moment(today, DATE_FMT).subtract(1, 'month').format('YYYY-MM');
    if (!monthCurrent && fm.monthlyPeriod === previousMonth) {
        const previous = readXp(fm, 'monthlyXp', 'monthlyLevel');
        const carried = { xp: 0, level: 1 };
        applyXP(carried, totalXp(previous.level, previous.xp) * MONTHLY_CARRYOVER);
        monthlyLevel = carried.level;
        monthlyXp = carried.xp;
    }
    const monthlyHistory = normalizeMonthlyHistory(fm.monthlyHistory);

    // slotsDoneToday is only valid for the current calendar day.
    const storedDate     = fm.timesTodayDate ?? null;
    const isToday        = storedDate === today;
    const rawSlots       = isToday ? (fm.slotsDoneToday ?? []) : [];
    const slotsDoneToday = Array.isArray(rawSlots) ? rawSlots : [];

    // Track the XP amount and date that a non-negotiable penalty may reverse.
    let xpToday = Number(fm.xpToday);
    if (!Number.isFinite(xpToday) || xpToday < 0) xpToday = 0;
    const xpTodayDate = fm.xpTodayDate ?? null;

    // Completion requires a recorded streak update, not just a matching slot count.
    const todayActive = activeDays.includes(moment(today, DATE_FMT).day()) && slots.length > 0;
    const doneToday   = todayActive && lastCompletedDate === today;

    return {
        file,
        label:      fm.title ?? file.basename,
        icon:       fm.icon  ?? '❓',
        activeDays, timeless, slots, timesPerDay,
        instanceSet, instances,   // display-only, decoded from the bitmap
        bitmapHex, bitmapEpoch,
        slotRecords: records, schedule,
        streak: currentStreakDisplay(streakCurrent, lastCompletedDate, schedule, today, graceUsed),
        graceUsed,
        graceDay: graceGap(lastCompletedDate, schedule, today, graceUsed),
        identity: identityKey(fm.identity),
        streakCurrent, streakBest, lastCompletedDate, totalCompletions, verifiedChecks,
        level, xp, xpNeeded: xpForLevel(level),
        monthlyLevel, monthlyXp, monthlyXpNeeded: xpForLevel(monthlyLevel), monthKey,
        monthlyHistory,
        monthlyPeriod: fm.monthlyPeriod ?? null,
        slotsDoneToday, xpToday, xpTodayDate,
        todayKey: today, todayActive, doneToday,
    };
}

// Match whole folder names only. An empty folder matches nothing, because loading a
// habit writes frontmatter to its note.
function isInHabitFolder(path, folder) {
    const root = String(folder || '').trim().replace(/^\/+|\/+$/g, '');
    return root !== '' && path.startsWith(`${root}/`);
}

async function loadHabits(app, folder, backups, dateKey) {
    const files = app.vault.getMarkdownFiles().filter(f => isInHabitFolder(f.path, folder));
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
        compactHabitFrontmatter(fm);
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
        streakCurrent:     liveState.streakCurrent,
        streakBest:        liveState.streakBest,
        lastCompletedDate: liveState.lastCompletedDate,
        graceUsed:         liveState.graceUsed ?? null,
        totalCompletions:  liveState.totalCompletions,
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
        graceUsed:         liveState.graceUsed ?? null,
        totalCompletions:  liveState.totalCompletions,
        verifiedChecks:    liveState.verifiedChecks,
        xp:                roundXp(totalXp(liveState.level, liveState.xp)),
        monthlyXp:         roundXp(totalXp(liveState.monthlyLevel, liveState.monthlyXp)),
        monthlyHistory:    compactMonthlyHistory(liveState.monthlyHistory),
        monthlyPeriod:     liveState.monthKey,
        ...trimBitmap(liveState.bitmapHex, liveState.bitmapEpoch),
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
        streakCurrent:     h.streakCurrent,
        streakBest:        h.streakBest,
        lastCompletedDate: h.lastCompletedDate,
        graceUsed:         h.graceUsed,
        totalCompletions:  h.totalCompletions,
        verifiedChecks:    h.verifiedChecks,
        bitmapHex:         h.bitmapHex,
        bitmapEpoch:       h.bitmapEpoch,
    };
}

// Apply check-in rewards to lifetime and monthly XP.
function applyCheckin(h, liveState, penalty = false, waterMultiplier = 1, chainMultiplier = 1, comboBonus = 0, revisionMultiplier = 1, focusMultiplier = 1, minimal = false) {
    if (minimal) { waterMultiplier = chainMultiplier = revisionMultiplier = focusMultiplier = 1; comboBonus = 0; }
    liveState.verifiedChecks = (liveState.verifiedChecks || 0) + 1;
    const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.schedule, h.todayKey, liveState.graceUsed);
    const base = minimal ? BASE_XP : xpPerPress(streak, penalty);
    const chainBonus = base * (chainMultiplier - 1);
    const waterBonus = (base + chainBonus) * (waterMultiplier - 1);
    const revisionBonus = (base + chainBonus) * (revisionMultiplier - 1);
    const focusBonus = (base + chainBonus) * (focusMultiplier - 1);
    const randomBonus = !minimal && Math.random() < RANDOM_REWARD_CHANCE
        ? 1 + Math.floor(Math.random() * RANDOM_REWARD_MAX_XP)
        : 0;
    const earned = base + chainBonus + waterBonus + revisionBonus + focusBonus + randomBonus + comboBonus;
    const previousLifetimeLevel = liveState.level;
    const previousMonthlyLevel = liveState.monthlyLevel;
    applyXP(liveState, earned);
    applyMonthlyXP(liveState, earned);
    if (liveState.xpTodayDate !== h.todayKey) liveState.xpToday = 0;
    liveState.xpToday = (liveState.xpToday || 0) + earned;
    liveState.xpTodayDate = h.todayKey;

    const finished = liveState.slotsDoneToday.length >= h.timesPerDay;
    if (finished) {
        liveState.set.add(h.todayKey);
        bumpStreakOnComplete(liveState, h.schedule, h.todayKey);
        const bm = markBitmapDone(liveState.bitmapHex, liveState.bitmapEpoch, h.todayKey);
        liveState.bitmapHex   = bm.completionBitmap;
        liveState.bitmapEpoch = bm.bitmapEpoch;
    }
    const newStreak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.schedule, h.todayKey, liveState.graceUsed);
    const achievement = finished && [7, 30, 365].includes(newStreak) ? newStreak : null;
    return {
        earned, finished, minimal, base, streakBonus: base - BASE_XP, waterBonus, revisionBonus, focusBonus, chainBonus, randomBonus, comboBonus,
        leveledUp: liveState.level > previousLifetimeLevel || liveState.monthlyLevel > previousMonthlyLevel,
        achievement,
    };
}

// Monthly level progress before and after a check-in, for the XP bar.
function xpBarData(before, after, earned) {
    return {
        level: after.monthlyLevel,
        needed: xpForLevel(after.monthlyLevel),
        from: after.monthlyLevel > before.monthlyLevel ? 0 : before.monthlyXp,
        to: after.monthlyXp,
        earned,
        leveledUp: after.monthlyLevel > before.monthlyLevel,
    };
}

// One cell per day for the last `weeks` weeks, one column per week (Mon–Sun).
function buildHeatmap(container, habit, weeks = 3) {
    const today = hrNow().startOf('day');
    const start = today.clone().startOf('isoWeek').subtract(weeks - 1, 'weeks');
    const created = habit.file.stat?.ctime ? moment(habit.file.stat.ctime) : null;
    const grid = container.createDiv({ cls: 'hr-heatmap', attr: { role: 'img', 'aria-label': `${habit.label}: last ${weeks} weeks` } });
    grid.style.setProperty('--hr-heat-weeks', weeks);
    for (let day = start.clone(); day.isSameOrBefore(today.clone().endOf('isoWeek'), 'day'); day.add(1, 'day')) {
        const key = day.format(DATE_FMT);
        const state = day.isAfter(today, 'day') ? 'is-future'
            : habit.instanceSet.has(key) ? 'is-done'
                : habitScheduledOn(habit, day) && day.isBefore(today, 'day') && !(created && day.isBefore(created, 'day')) ? 'is-missed'
                    : day.isSame(today, 'day') && habitScheduledOn(habit, day) ? 'is-today' : 'is-off';
        grid.createDiv({ cls: `hr-heat ${state}`, attr: { title: `${day.format('ddd D MMM')}: ${
            { 'is-done': 'done', 'is-missed': 'missed', 'is-today': 'due today', 'is-off': 'not scheduled', 'is-future': '' }[state]}` } });
    }
}

const IDENTITIES = {
    health: { label: 'Health', icon: '❤️' },
    karma:  { label: 'Karma',  icon: '☯️' },
    skill:  { label: 'Skill',  icon: '🧠' },
};
const identityKey = value => {
    const key = String(value ?? '').trim().toLowerCase();
    return IDENTITIES[key] ? key : '';
};
const identityLabel = key => IDENTITIES[key]?.label ?? '';

// Completed days per identity between two dates: each one is a vote for who you're becoming.
function identityVotes(habits, start, end) {
    const votes = new Map();
    habits.filter(habit => habit.identity).forEach(habit => {
        let count = 0;
        for (const key of habit.instanceSet) {
            const day = moment(key, DATE_FMT);
            if (day.isSameOrAfter(start, 'day') && day.isSameOrBefore(end, 'day')) count++;
        }
        const label = identityLabel(habit.identity);
        votes.set(label, (votes.get(label) || 0) + count);
    });
    return [...votes].sort((a, b) => b[1] - a[1]);
}

// One level per 'I am…' category, pooled from the lifetime XP of its habits.
function buildIdentityLevels(container, habits) {
    const wrap = container.createDiv({ cls: 'hr-panel hr-identity-levels hr-reveal' });
    wrap.createDiv({ cls: 'hr-panel-title', text: 'I am…' });
    const today = hrNow().startOf('day');
    const votes = new Map(identityVotes(habits, today.clone().startOf('month'), today));
    Object.entries(IDENTITIES).forEach(([key, { label, icon }]) => {
        const members = habits.filter(habit => habit.identity === key);
        const stat = pooledLevel(members, 'xp', 'level');
        const card = wrap.createDiv({ cls: `hr-identity-card hr-identity-${key}` + (members.length ? '' : ' is-empty') });
        card.createDiv({ cls: 'hr-identity-icon', text: icon });
        const body = card.createDiv('hr-identity-body');
        const head = body.createDiv('hr-identity-head');
        head.createSpan({ cls: 'hr-identity-name', text: label });
        const level = head.createSpan({ cls: 'hr-identity-level' });
        level.createSpan({ text: 'Lv ' });
        level.createSpan({ cls: 'hr-count', text: String(stat.level), attr: { 'data-count': String(stat.level) } });
        body.createDiv('hr-bar').createDiv({ cls: 'hr-bar-fill', attr: { 'data-width': (stat.xp / stat.xpNeeded * 100).toFixed(1) } });
        body.createDiv({ cls: 'hr-identity-foot', text: members.length
            ? `${members.map(habit => habit.icon).join(' ')} · ${votes.get(label) || 0} votes in ${today.format('MMMM')}`
            : 'No habits yet. Pick this in a habit\'s "I am" field.' });
    });
}

// Completion rate this month up to yesterday; on the 1st, last month instead.
function monthRate(habit, today = hrNow().startOf('day')) {
    const end = today.clone().subtract(1, 'day');
    return rateBetween(habit, end.clone().startOf('month'), end);
}

function rateBetween(habit, start, end) {
    const created = habit.file.stat?.ctime ? moment(habit.file.stat.ctime).startOf('day') : null;
    let scheduled = 0, completed = 0;
    for (let day = start.clone(); day.isSameOrBefore(end, 'day'); day.add(1, 'day')) {
        if (created && day.isBefore(created, 'day')) continue;
        if (!habitScheduledOn(habit, day)) continue;
        scheduled++;
        if (habit.instanceSet.has(day.format(DATE_FMT))) completed++;
    }
    return { scheduled, completed, rate: scheduled ? completed / scheduled : 0 };
}

// The scheduled habit with the lowest monthly completion rate earns FOCUS_MULTIPLIER today.
const FOCUS_MULTIPLIER = 1.5;
function pickFocusHabit(habits) {
    return habits
        .filter(habit => habit.todayActive)
        .map(habit => ({ habit, ...monthRate(habit) }))
        .filter(item => item.scheduled > 0)
        .sort((a, b) => a.rate - b.rate || b.scheduled - a.scheduled || a.habit.label.localeCompare(b.habit.label))[0]?.habit ?? null;
}

// Total XP behind a level and the XP into it.
function totalXp(level, xp) {
    let total = Number(xp) || 0;
    for (let l = 1; l < level; l++) total += xpForLevel(l);
    return total;
}

const roundXp = value => Math.round(value * 10) / 10;

// Notes store total XP. Older notes stored the level and the XP into it, which
// gives the same total; a missing level means level 1.
function readXp(source, xpKey = 'xp', levelKey = 'level') {
    const xp = Number(source?.[xpKey]), level = Number(source?.[levelKey]);
    const stat = { xp: 0, level: 1 };
    applyXP(stat, totalXp(Number.isFinite(level) && level >= 1 ? level : 1, Number.isFinite(xp) && xp >= 0 ? xp : 0));
    return stat;
}

function packXp(f) {
    for (const [xpKey, levelKey] of [['xp', 'level'], ['monthlyXp', 'monthlyLevel']]) {
        if (!(levelKey in f)) continue;
        const { level, xp } = readXp(f, xpKey, levelKey);
        f[xpKey] = roundXp(totalXp(level, xp));
        delete f[levelKey];
    }
}

const countEl = (parent, value, cls = '') => parent.createSpan({ cls: `hr-count ${cls}`.trim(), text: Number(value).toLocaleString(),
    attr: { 'data-count': String(value) } });

// Level emblem, XP bar and career totals; tapping "XP by habit" lists each habit's share.
function buildStatsHero(container, habits) {
    const lifetime = calcOverallLevel(habits);
    const monthly = calcOverallMonthlyLevel(habits);
    const progress = lifetime.xp / lifetime.xpNeeded * 100;
    const hero = container.createDiv({ cls: 'hr-panel hr-hero hr-reveal' });
    const emblem = hero.createDiv({ cls: 'hr-emblem', attr: { 'data-ring': progress.toFixed(1) } });
    const core = emblem.createDiv('hr-emblem-core');
    core.createSpan({ cls: 'hr-emblem-label', text: 'Level' });
    countEl(core, lifetime.level, 'hr-emblem-level');

    const info = hero.createDiv('hr-hero-info');
    info.createDiv({ cls: 'hr-panel-title', text: 'Lifetime level' });
    const xpLine = info.createDiv('hr-hero-xp');
    countEl(xpLine, lifetime.xp);
    xpLine.appendText(` / ${lifetime.xpNeeded.toLocaleString()} XP to Lv ${lifetime.level + 1}`);
    info.createDiv('hr-bar hr-bar-lg').createDiv({ cls: 'hr-bar-fill', attr: { 'data-width': progress.toFixed(1) } });
    const month = info.createDiv('hr-hero-month');
    month.appendText(`${hrNow().format('MMMM')} · Lv `);
    countEl(month, monthly.level);

    const tiles = hero.createDiv('hr-tiles');
    [
        ['Reps', habits.reduce((total, habit) => total + (habit.totalCompletions || 0), 0)],
        ['Check-ins', habits.reduce((total, habit) => total + (habit.verifiedChecks || 0), 0)],
        ['Best streak', Math.max(0, ...habits.map(habit => habit.streakBest || 0))],
        ['Top streak now', Math.max(0, ...habits.map(habit => habit.streak || 0))],
        ['Habits', habits.length],
    ].forEach(([label, value]) => {
        const tile = tiles.createDiv('hr-tile');
        countEl(tile, value, 'hr-tile-value');
        tile.createSpan({ cls: 'hr-tile-label', text: label });
    });

    const toggle = hero.createEl('button', { cls: 'hr-hero-toggle', text: 'XP by habit', attr: { type: 'button', 'aria-expanded': 'false' } });
    const list = hero.createDiv('hr-lifetime-breakdown');
    list.hide();
    const shares = habits.map(habit => ({ habit, xp: totalXp(habit.level, habit.xp) })).sort((x, y) => y.xp - x.xp);
    const sum = shares.reduce((total, item) => total + item.xp, 0) || 1;
    const max = Math.max(1, ...shares.map(item => item.xp));
    shares.forEach(({ habit, xp }) => {
        const row = list.createDiv('hr-lifetime-row');
        row.createSpan({ cls: 'hr-lifetime-name', text: `${habit.icon} ${habit.label}` });
        row.createDiv('hr-bar').createDiv({ cls: 'hr-bar-fill', attr: { style: `width:${(xp / max * 100).toFixed(1)}%` } });
        row.createSpan({ cls: 'hr-lifetime-xp', text: `${Math.round(xp)} XP · ${Math.round(xp / sum * 100)}%` });
    });
    toggle.addEventListener('click', () => {
        const open = toggle.getAttribute('aria-expanded') !== 'true';
        toggle.setAttribute('aria-expanded', String(open));
        list.toggle(open);
    });
}

// Count-ups, filling bars and staggered reveals; final values at once when not animating.
function runStatsMotion(root, animate) {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    const play = animate && !reduce;
    root.toggleClass('hr-animate', !!play);
    root.querySelectorAll('.hr-reveal').forEach((el, i) => el.style.setProperty('--hr-i', String(i)));
    root.querySelectorAll('.hr-trophy').forEach((el, i) => el.style.setProperty('--hr-j', String(Math.min(i, 16))));
    const bars = [...root.querySelectorAll('[data-width]')];
    const counts = [...root.querySelectorAll('[data-count]')];
    const rings = [...root.querySelectorAll('[data-ring]')];
    const finish = () => {
        bars.forEach(bar => { bar.style.width = `${bar.dataset.width}%`; });
        counts.forEach(el => { el.textContent = Number(el.dataset.count).toLocaleString(); });
        rings.forEach(el => el.style.setProperty('--hr-ring', el.dataset.ring));
    };
    if (!play) { finish(); return; }
    bars.forEach(bar => { bar.style.width = '0%'; });
    counts.forEach(el => { el.textContent = '0'; });
    rings.forEach(el => el.style.setProperty('--hr-ring', '0'));
    const start = performance.now() + 250, duration = 1100;
    const ease = t => 1 - (1 - t) ** 3;
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        bars.forEach(bar => { bar.style.width = `${bar.dataset.width}%`; });
    }));
    const step = now => {
        if (!root.isConnected) return;
        const t = Math.max(0, Math.min(1, (now - start) / duration));
        const k = ease(t);
        counts.forEach(el => {
            const target = Number(el.dataset.count);
            el.textContent = (Number.isInteger(target) ? Math.round(target * k) : Math.round(target * k * 10) / 10).toLocaleString();
        });
        rings.forEach(el => el.style.setProperty('--hr-ring', String(Number(el.dataset.ring) * k)));
        if (t < 1) window.requestAnimationFrame(step); else finish();
    };
    window.requestAnimationFrame(step);
}

// One axis per habit: this month's completion rate, with the two previous months as ghost shapes.
const SVG_NS = 'http://www.w3.org/2000/svg';
function buildCompletionRadar(container, stats) {
    const W = 340, H = 320, cx = W / 2, cy = H / 2, R = 104;
    const month = hrNow().startOf('month');
    const past = [1, 2].map(back => {
        const start = month.clone().subtract(back, 'months');
        return stats.map(({ habit }) => rateBetween(habit, start, start.clone().endOf('month')).rate);
    });
    const angle = i => -Math.PI / 2 + i * 2 * Math.PI / stats.length;
    const point = (i, r) => [cx + Math.cos(angle(i)) * r, cy + Math.sin(angle(i)) * r];
    const layout = container.createDiv('hr-radar-layout');
    const wrap = layout.createDiv('hr-radar');
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Completion rate per habit this month');
    wrap.appendChild(svg);
    const add = (tag, attrs) => {
        const el = document.createElementNS(SVG_NS, tag);
        Object.entries(attrs).forEach(([key, value]) => el.setAttribute(key, value));
        svg.appendChild(el);
        return el;
    };
    [.25, .5, .75, 1].forEach(f => add('circle', { cx, cy, r: R * f, class: 'hr-radar-ring' }));
    stats.forEach((_, i) => { const [x, y] = point(i, R); add('line', { x1: cx, y1: cy, x2: x, y2: y, class: 'hr-radar-axis' }); });
    const shape = (rates, cls) => add('polygon', {
        points: rates.map((rate, i) => point(i, R * Math.max(rate, .02)).map(n => n.toFixed(1)).join(',')).join(' '),
        class: cls,
    });
    shape(past[1], 'hr-radar-ghost is-older');
    shape(past[0], 'hr-radar-ghost');
    shape(stats.map(item => item.rate), 'hr-radar-shape');
    stats.forEach((item, i) => {
        const [x, y] = point(i, R * Math.max(item.rate, .02));
        add('circle', { cx: x, cy: y, r: 4.5, class: 'hr-radar-dot' });
    });

    const side = layout.createDiv('hr-radar-side');
    const showHint = () => { side.empty(); side.createDiv({ cls: 'hr-radar-hint', text: 'Tap a habit to see its last 3 weeks' }); };
    showHint();
    stats.forEach((item, i) => {
        const [x, y] = point(i, R + 34);
        const label = wrap.createEl('button', { cls: 'hr-radar-label', attr: {
            type: 'button', 'aria-pressed': 'false',
            style: `left:${(x / W * 100).toFixed(2)}%;top:${(y / H * 100).toFixed(2)}%`,
            title: `${item.completed}/${item.scheduled} scheduled days · last month ${Math.round(past[0][i] * 100)}%`,
        } });
        label.createSpan({ cls: 'hr-radar-value', text: `${Math.round(item.rate * 100)}` });
        label.createSpan({ cls: 'hr-radar-name', text: `${item.habit.icon} ${item.habit.label}` });
        label.addEventListener('click', () => {
            const selected = label.getAttribute('aria-pressed') === 'true';
            wrap.querySelectorAll('.hr-radar-label').forEach(el => el.setAttribute('aria-pressed', 'false'));
            if (selected) { showHint(); return; }
            label.setAttribute('aria-pressed', 'true');
            side.empty();
            side.createDiv({ cls: 'hr-radar-side-title', text: `${item.habit.icon} ${item.habit.label}` });
            buildHeatmap(side, item.habit, 3);
            side.createDiv({ cls: 'hr-radar-side-note', text: `${item.completed}/${item.scheduled} days this month` });
            side.createDiv({ cls: 'hr-radar-side-note', text: `Best streak ${item.habit.streakBest}` });
            side.createDiv({ cls: 'hr-radar-side-note', text: `${item.habit.totalCompletions} reps in total` });
        });
    });
    const legend = container.createDiv('hr-radar-legend');
    [['is-now', 'This month'], ['is-last', moment(month).subtract(1, 'month').format('MMM')], ['is-older', moment(month).subtract(2, 'months').format('MMM')]]
        .forEach(([cls, text]) => { const item = legend.createSpan(); item.createEl('i', { cls }); item.appendText(text); });
}

function formatXPBreakdown(result) {
    const parts = [`base ${BASE_XP}`];
    if (result.minimal) parts.push('2-minute version');
    if (result.streakBonus > 0) parts.push(`streak +${result.streakBonus.toFixed(1)}`);
    if (result.waterBonus > 0) parts.push(`water +${result.waterBonus.toFixed(1)}`);
    if (result.revisionBonus > 0) parts.push(`revision +${result.revisionBonus.toFixed(1)}`);
    if (result.chainBonus > 0) parts.push(`chain +${result.chainBonus.toFixed(1)}`);
    if (result.focusBonus > 0) parts.push(`focus +${result.focusBonus.toFixed(1)}`);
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
/* ── Sub-habit checklist ────────────────────────────────────── */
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
        if (slot.name && slot.raw) chip.createEl('span', { cls: 'subchip-time', text: slot.raw });
        const cueEl = slot.cue && !isDone ? domEl('span', 'subchip-cue') : null;
        if (cueEl) cueEl.setText(slot.cue);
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
        if (cueEl) nameEl.appendChild(cueEl);
        if (isDone) {
            chip.createEl('span', { cls: 'subchip-check', text: '✓' });
        } else if (locked) {
            chip.createEl('span', { cls: 'subchip-lock', text: '🔒' });
        } else if (onSegPress && !allDone && (!opts.canPress || opts.canPress(i))) {
            const late = opts.penaltyFor?.(i) ?? false;
            if (slot.min) {
                const small = chip.createEl('button', { cls: 'subchip-btn subchip-min-btn' + (opts.slump ? ' is-suggested' : ''), text: '2′' });
                small.setAttribute('aria-label', `2-minute version of ${name}: ${slot.min}`);
                small.setAttribute('title', `2-minute version: ${slot.min} (keeps the streak, base XP only)`);
                small.onclick = e => { e.stopPropagation(); onSegPress(i, small, e, chip, true); };
            }
            const btn = chip.createEl('button', { cls: 'subchip-btn', text: late ? '±' : '+' });
            btn.setAttribute('aria-label', `Check in ${name}`);
            if (late) btn.setAttribute('title', 'Late: no streak bonus');
            btn.onclick = e => { e.stopPropagation(); onSegPress(i, btn, e, chip); };
        }
    });
    return wrap;
}

/* ── Compact row ────────────────────────────────────────────── */
function buildCompactRow(h, liveState, opts = {}) {
    const { allDone, countdown, onPill, onLabel, nonNegotiables = [], focus = false } = opts;
    const row = domEl('div', 'habit-compact-row');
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
    if (focus) {
        title.createEl('span', { cls: 'habit-focus-badge', text: `×${FOCUS_MULTIPLIER}`,
            attr: { title: `Needs attention: ${FOCUS_MULTIPLIER}× XP today`, 'aria-label': `Needs attention, ${FOCUS_MULTIPLIER} times XP today` } });
    }
    if (h.graceDay && !allDone) {
        title.createEl('span', { cls: 'habit-grace-badge', text: 'don’t miss twice',
            attr: { title: `Missed ${moment(h.graceDay, DATE_FMT).format('ddd D MMM')}. Do it today to keep the ${h.streak}-day streak.` } });
    }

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
                const streak = currentStreakDisplay(liveState.streakCurrent, liveState.lastCompletedDate, h.schedule, h.todayKey, liveState.graceUsed);
                segEl.textContent = streak > 0 ? `+${streak}🔥` : '＋';
            }
        }
        if (!isDone && onPill) segEl.onclick = e => { e.stopPropagation(); onPill(segEl, e, pillWrap); };
    }

    if (countdown) {
        const detail = row.createEl('div', { cls: 'habit-card-details' });
        detail.createEl('span', { cls: 'habit-countdown', text: `◷ ${countdown}` });
    }
    return row;
}

/* ═══════════════════════════════════════════════════════════════
   DASHBOARD VIEW
═══════════════════════════════════════════════════════════════ */
class HabitDashboardView extends ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin      = plugin;
        this._pressingMap  = new Map();
    }
    getViewType() { return VIEW_TYPE_DASHBOARD; }
    async onOpen() { this.requestRender(); }

    requestRender() {
        this._render().catch(error => {
            console.error('[HabitRadar] dashboard render failed:', error);
            new Notice('Habit Radar: could not refresh the dashboard.');
        });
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
        this._focusPath = this.plugin._focusHabitPath(habits);
        this._doneSubHabitKeys = new Set();
        habits.forEach(habit => habit.slots.forEach((slot, index) => {
            if (habit.slotsDoneToday.includes(slotKey(slot, index))) {
                this._doneSubHabitKeys.add(habitSlotRef(habit, slot, index));
            }
        }));
        const root   = this.containerEl.children[1];
        const scrollTop = root.querySelector('.habit-dashboard-scroll')?.scrollTop ?? 0;
        root.empty();
        root.addClass('habit-dashboard-view');
        this.plugin._applyBreakTint(root);
        const scroll = root.createEl('div', { cls: 'habit-dashboard-scroll' });
        window.requestAnimationFrame(() => { if (scroll.isConnected) scroll.scrollTop = scrollTop; });

        this._buildCooldownStarted(scroll);
        if (isTermBreakOn()) {
            const range = breakRangeFor(hrNow().format(DATE_FMT));
            scroll.createEl('div', { cls: 'habit-term-break-banner',
                text: range ? `🏖 Term break until ${moment(range.end, DATE_FMT).format('D MMM')}` : '🏖 Term break' });
        }
        if (s.flexModeActive) {
            scroll.createEl('div', { cls: 'habit-flex-mode-banner', text: 'Flex Mode is active' });
        }
        const today = hrNow();
        const scheduled = habits.filter(h => h.todayActive);
        if (this.plugin._morningLineMissing()) {
            const lock = scroll.createEl('button', { cls: 'habit-morning-lock', attr: { type: 'button' } });
            lock.createSpan({ text: '☀ Write this morning\'s line to unlock check-ins' });
            lock.createSpan({ cls: 'habit-morning-lock-go', text: 'Write' });
            lock.onclick = () => this.plugin._writeMorningLine();
        }
        this._buildNonNegotiableSummary(scroll, habits);
        if (s.waterEnabled) this._buildWaterCard(scroll);
        if (s.revisionEnabled) this._buildRevisionCard(scroll);
        if (isInCooldown(s)) {
            this._buildDailyCompletionSummary(scroll, habits, today);
            this._buildMonthRecap(scroll, habits);
            return;
        }

        if (!habits.length) {
            scroll.createEl('p', { text: `⚠️ No habits found in ${s.habitFolder}`,
                attr: { style: 'color:var(--text-muted);padding:20px;text-align:center;' } });
            return;
        }

        const isFinished = h => h.doneToday || h.slotsDoneToday.length >= h.timesPerDay;
        const pending  = scheduled.filter(h => !isFinished(h));
        const finished = scheduled.filter(isFinished);
        // An anytime/chain-only habit that chains after another unfinished habit is
        // shown directly below that habit instead of in its own section.
        const pendingPaths = new Set(pending.map(h => h.file.path));
        const prerequisiteOf = h => {
            if (!h.timeless) return null;
            const ref = h.slots.find(slot => slot.type === 'chain' && slot.dependsOn)?.dependsOn;
            const path = ref ? ref.slice(0, ref.lastIndexOf('::')) : null;
            return path && path !== h.file.path && pendingPaths.has(path) ? path : null;
        };
        this._followers = new Map();
        this._rendered = new Set();
        pending.forEach(h => {
            const path = prerequisiteOf(h);
            if (!path) return;
            if (!this._followers.has(path)) this._followers.set(path, []);
            this._followers.get(path).push(h);
        });
        const leads    = pending.filter(h => !prerequisiteOf(h));
        const timeless = leads.filter(h => h.timeless);
        const timed    = leads.filter(h => !h.timeless);

        if (timeless.length) {
            scroll.createEl('div', { cls: 'habit-section-label', text: '☀' });
            timeless.forEach(h => this._buildTimelessRow(scroll, h));
        }
        if (timed.length) {
            scroll.createEl('div', { cls: 'habit-section-label', text: '◷' });
            this._buildTimeline(scroll, timed);
        }
        if (finished.length) {
            scroll.createEl('div', { cls: 'habit-section-label', text: `✓ Done · ${finished.length}/${scheduled.length}` });
            finished.forEach(h => this._buildInlineEntry(scroll, h, makeLiveState(h), { finished: true }));
        }
        this._buildMonthRecap(scroll, habits);
    }

    // Shown on the first two days of a month.
    _buildMonthRecap(container, habits) {
        const today = hrNow().startOf('day');
        if (today.date() > 2 || !habits.length) return;
        const start = today.clone().subtract(1, 'month').startOf('month');
        const end = start.clone().endOf('month');
        const key = start.format('YYYY-MM');
        const entries = habits.map(habit => habit.monthlyHistory.find(entry => entry.month === key)).filter(Boolean);
        const rates = habits.map(habit => ({ habit, ...rateBetween(habit, start, end) }));
        const scheduled = rates.reduce((total, item) => total + item.scheduled, 0);
        if (!scheduled && !entries.length) return;
        const completed = rates.reduce((total, item) => total + item.completed, 0);
        let perfectDays = 0;
        for (let day = start.clone(); day.isSameOrBefore(end, 'day'); day.add(1, 'day')) {
            const due = habits.filter(habit => habitScheduledOn(habit, day)
                && !(habit.file.stat?.ctime && day.isBefore(moment(habit.file.stat.ctime), 'day')));
            if (due.length && due.every(habit => habit.instanceSet.has(day.format(DATE_FMT)))) perfectDays++;
        }
        const earned = entries.reduce((total, entry) => total + totalXp(entry.level, entry.xp), 0);
        const best = rates.filter(item => item.scheduled > 0).sort((a, b) => b.rate - a.rate)[0];
        const card = container.createEl('section', { cls: 'hr-recap' });
        card.createEl('h3', { cls: 'hr-recap-title', text: `📅 ${start.format('MMMM')} recap` });
        const grid = card.createDiv('hr-recap-grid');
        [
            [`Lv ${entries.length ? pooledLevel(entries, 'xp', 'level').level : 1}`, 'Level reached'],
            [`${Math.round(earned)}`, 'Monthly XP'],
            [`${scheduled ? Math.round(completed / scheduled * 100) : 0}%`, 'Completion'],
            [`${perfectDays}`, 'Perfect days'],
        ].forEach(([value, label]) => {
            const stat = grid.createDiv('hr-recap-stat');
            stat.createEl('strong', { text: value });
            stat.createSpan({ text: label });
        });
        const notes = [];
        if (best) notes.push(`Best habit: ${best.habit.icon} ${best.habit.label} (${Math.round(best.rate * 100)}%)`);
        const votes = identityVotes(habits, start, end).filter(([, count]) => count > 0);
        if (votes.length) notes.push(`Votes cast: ${votes.map(([identity, count]) => `${identity} ${count}`).join(' · ')}`);
        if (earned > 0) notes.push(`${Math.round(MONTHLY_CARRYOVER * 100)}% of last month's XP carried into ${today.format('MMMM')}.`);
        notes.forEach(text => card.createEl('p', { cls: 'hr-recap-note', text }));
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
        return completionOn(habits, date);
    }

    _buildStatistics(container, habits) {
        const today = hrNow().startOf('day');
        // Today only counts once it's done, so an unfinished day doesn't lower the rate.
        const stats = habits.map(habit => ({ habit, ...rateBetween(habit, today.clone().startOf('month'),
            habit.instanceSet.has(today.format(DATE_FMT)) ? today : today.clone().subtract(1, 'day')) }));
        buildStatsHero(container, habits);
        buildIdentityLevels(container, habits);

        const panel = container.createDiv({ cls: 'hr-panel hr-radar-panel hr-reveal' });
        panel.createDiv({ cls: 'hr-panel-title', text: 'Habit completion' });
        if (stats.length < 3) {
            panel.createEl('p', { cls: 'hr-stats-empty', text: 'The completion radar needs at least three habits.' });
        } else {
            buildCompletionRadar(panel, stats);
        }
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
            .filter(h => h.xpTodayDate === h.todayKey)
            .reduce((total, habit) => total + (Number.isFinite(habit.xpToday) ? habit.xpToday : 0), 0);
        const incomplete = status.done < status.total;
        const todayKey = hrNow().format(DATE_FMT);
        const penaltyApplied = this.plugin.runState.nnPenaltyAppliedDate === todayKey;
        summary.createEl('span', {
            cls: 'hr-nn-risk',
            text: penaltyApplied
                ? `−${(Number(this.plugin.runState.nnPenaltyAmount) || 0).toFixed(1)} XP lost`
                : incomplete ? `−${atRisk.toFixed(1)} XP at risk` : 'XP protected',
            attr: { title: isCooldownPaused(this.plugin.settings)
                ? 'Cooldown is paused: monthly XP is lost if all scheduled non-negotiables are not complete by the end of the day'
                : 'Monthly XP lost if all scheduled non-negotiables are not complete by one hour after cooldown starts' },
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
        const tracker = container.createEl('section', { cls: 'hr-water-card' });
        tracker.createEl('span', { cls: 'hr-water-icon', text: '📝' });
        const heading = tracker.createEl('div', { cls: 'hr-widget-heading' });
        heading.setAttribute('aria-label', 'Revision score tracker');
        heading.createEl('strong', { text: `${revision.scored}/${revision.completed} marks` });
        heading.createEl('span', { text: `+${Math.round((revision.mult - 1) * 100)}% XP` });
        heading.setAttribute('title', `${percentage.toFixed(0)}% of completed marks scored`);
        const content = tracker.createEl('div', { cls: 'hr-water-content' });
        content.createEl('div', { cls: 'hr-widget-progress' })
            .createEl('div', { attr: { style: `width:${Math.min(percentage, 100).toFixed(1)}%` } });
        const add = tracker.createEl('button', { cls: 'hr-water-add', text: '+marks' });
        add.setAttribute('type', 'button');
        add.setAttribute('aria-label', 'Add revision score');
        add.onclick = () => this.plugin._openRevisionScoreModal();
    }

    _buildTimelessRow(container, h) {
        this._buildInlineEntry(container, h, makeLiveState(h));
    }

    // A habit header (with one-tap pill for the next sub-habit) followed by every
    // sub-habit for today, each with its own check-in button.
    _buildInlineEntry(container, h, liveState, opts = {}) {
        const { countdown = null, windDown = false, overdue = false, finished = false, chainedAfter = null } = opts;
        if (this._rendered?.has(h.file.path)) return;
        this._rendered?.add(h.file.path);
        const s = this.plugin.settings;
        const doneSlots = new Set(liveState.slotsDoneToday);
        const entry = container.createEl('div', { cls: 'habit-inline-entry' + (overdue ? ' habit-overdue' : '')
            + (chainedAfter ? ' habit-chained' : '') });
        if (chainedAfter) entry.setAttribute('title', `Chained after ${chainedAfter.label}`);
        const gateFor = idx => fullSlotGate(h, h.slots[idx], idx, doneSlots, s, this._doneSubHabitKeys);

        const pressSlot = async (idx, segEl, e, host, minimal = false) => {
            if (this._pressingMap.get(h.file.path)) return;
            if (this.plugin._checkinLocked()) return;
            const slot = h.slots[idx];
            if (!slot) return;
            const key = slotKey(slot, idx);
            if (doneSlots.has(key)) return;
            const { allowed, penalty } = gateFor(idx);
            if (!allowed) return;
            liveState.slotsDoneToday.push(key);
            doneSlots.add(key);
            await this._press(h, liveState, segEl, e, host, penalty, chainMultiplier(slot, idx), slot.name, minimal);
            render();
        };

        const render = () => {
            entry.empty();
            const allDone = finished || liveState.slotsDoneToday.length >= h.timesPerDay;
            entry.toggleClass('habit-inline-done', allDone);
            const nextIdx = h.slots.findIndex((slot, i) => !doneSlots.has(slotKey(slot, i)));
            const nextAllowed = nextIdx >= 0 && gateFor(nextIdx).allowed;
            const row = buildCompactRow(h, liveState, {
                allDone,
                nonNegotiables: s.nonNegotiables,
                focus: h.file.path === this._focusPath,
                onLabel: () => openHabitFile(this.app, h.file),
                countdown: allDone ? null : countdown,
                onPill: nextAllowed ? (segEl, e, host) => pressSlot(nextIdx, segEl, e, host) : null,
            });
            if (windDown) row.setAttribute('title', 'Wind-down habit: can be checked in during cooldown');
            this._attachHabitMenu(row, h);
            entry.appendChild(row);
            if (!allDone && (h.slots.length > 1 || (h.slots[0]?.name && h.slots[0].name !== h.label)
                || h.slots.some(slot => slot.min || slot.cue))) {
                entry.appendChild(buildSubHabitChips(h, liveState, h.slots, doneSlots, pressSlot, {
                    penaltyFor: idx => gateFor(idx).penalty,
                    app: this.app,
                    nonNegotiables: s.nonNegotiables,
                    globalDoneKeys: this._doneSubHabitKeys,
                    canPress: idx => gateFor(idx).allowed,
                    slump: _cooldownPaused,
                }));
            }
        };
        render();
        for (const follower of this._followers?.get(h.file.path) ?? []) {
            this._buildInlineEntry(container, follower, makeLiveState(follower), { chainedAfter: h });
        }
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

            const hasLater   = timedSlots.some(sl => !isDone(sl) && getSlotState(sl).state !== 'active' && getSlotState(sl).state !== 'soon');

            let state;
            if (activeSlot)                                              state = 'active';
            else if (soonSlot)                                                state = 'soon';
            else if (nextSlot && getSlotState(nextSlot).state === 'later')   state = 'later';
            else if (hasLater)                                                state = 'off-window';
            else                                                              state = 'done-partial';

            return { h, liveState, doneSlots, activeSlot, soonSlot, nextSlot, state, windDown };
        });

        const order = { 'active':0,'soon':1,'off-window':2,'later':3,'done-partial':4 };
        items.sort((a,b) => order[a.state] - order[b.state]);
        items.forEach(item => this._buildTimedEntry(container, item));
    }

    _buildTimedEntry(container, { h, liveState, nextSlot, state, windDown }) {
        this._buildInlineEntry(container, h, liveState, {
            windDown,
            overdue: state === 'off-window',
            countdown: nextSlot && state !== 'active'
                ? formatCountdown(getSlotState(nextSlot).minsUntilStart) : null,
        });
    }

    // Right-click, or long-press on touch screens, opens a menu for the habit.
    _attachHabitMenu(row, h) {
        const show = position => {
            const menu = new Menu();
            menu.addItem(item => item.setTitle('Edit sub-habits').setIcon('pencil')
                .onClick(() => this.plugin._editSubHabits(h.file.path)));
            menu.addItem(item => item.setTitle('Open habit note').setIcon('file-text')
                .onClick(() => openHabitFile(this.app, h.file)));
            menu.addItem(item => item.setTitle('Reflect on this habit').setIcon('feather')
                .onClick(() => this.plugin._createReflection(h)));
            menu.showAtPosition(position);
        };
        row.addEventListener('contextmenu', event => {
            event.preventDefault();
            show({ x: event.clientX, y: event.clientY });
        });
        let timer = null;
        const cancel = () => { clearTimeout(timer); timer = null; };
        row.addEventListener('touchstart', event => {
            const touch = event.touches[0];
            cancel();
            timer = setTimeout(() => {
                timer = null;
                row.dataset.longPress = '1';
                show({ x: touch.clientX, y: touch.clientY });
            }, 550);
        }, { passive: true });
        row.addEventListener('touchmove', cancel, { passive: true });
        row.addEventListener('touchend', event => {
            cancel();
            if (row.dataset.longPress) {
                delete row.dataset.longPress;
                event.preventDefault();
            }
        });
    }

    async _press(h, liveState, segEl, e, host, penalty = false, extraMult = 1, slotName = '', minimal = false) {
        if (this._pressingMap.get(h.file.path)) return;
        this._pressingMap.set(h.file.path, true);
        try {
            // Callers push the new slot key just before pressing.
            const before = snapshotLiveState(liveState);
            before.slotsDoneToday = before.slotsDoneToday.slice(0, -1);
            const isFinishing = liveState.slotsDoneToday.length >= h.timesPerDay;
            const comboBonus = this.plugin._dailyComboBonus(h.file.path, h.todayKey, isFinishing);
            const reward = applyCheckin(h, liveState, penalty, this.plugin._waterMultiplier(), extraMult, comboBonus, this.plugin._revisionMultiplier(), this.plugin._focusMultiplier(h), minimal);
            const { earned } = reward;
            spawnXPToast(host ?? segEl, `+${earned.toFixed(1)} XP`);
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
                const details = [formatXPBreakdown(reward)];
                if (h.identity) details.push(`+1 vote · ${identityLabel(h.identity)}`);
                if (reward.achievement) details.push(`🏅 ${reward.achievement}-day streak milestone!`);
                this.plugin._notifyCheckin(`${h.label} · ${slotName || 'check-in'}`, details.join(' · '),
                    () => this.plugin._undoCheckin(h, before, reward.finished), xpBarData(before, liveState, earned));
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
    async onOpen() { this._animateNext = true; this.refresh(); }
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
        scroll.className = 'habit-progress-scroll hr-stats-page';
        const title = scroll.createDiv({ cls: 'hr-stats-title hr-reveal' });
        title.createEl('h2', { text: 'Statistics' });
        title.createSpan({ text: hrNow().format('dddd D MMMM YYYY') });
        HabitDashboardView.prototype._buildStatistics.call(this, scroll, habits);
        await this._buildAchievementProgress(scroll, sequence);
        if (sequence !== this._renderSequence) return;
        const animate = this._animateNext;
        this._animateNext = false;
        const scrollTop = root.scrollTop;
        root.empty();
        this.plugin._applyBreakTint(root);
        root.appendChild(scroll);
        root.scrollTop = animate ? 0 : scrollTop;
        runStatsMotion(scroll, animate);
    }
    async _buildAchievementProgress(container, sequence) {
        const ach = this.plugin.achievements;
        const [vault, snapshot] = ach
            ? await Promise.all([ach.readVault(), this.plugin.buildAchievementSnapshot()]) : [null, null];
        if (sequence !== this._renderSequence) return;
        container = container.createDiv({ cls: 'hr-panel hr-ach-panel hr-reveal' });
        container.createDiv({ cls: 'hr-panel-title', text: 'Achievements' });
        if (!ach || !snapshot || !vault) {
            container.createEl('p', { cls: 'hr-stats-empty', text: 'Achievement progress is unavailable.' });
            return;
        }
        const others = REGISTRY.filter(a => a.id !== 'completionist');
        const unlockedCount = REGISTRY.filter(a => ach.isUnlocked(a.id)).length;
        container.createEl('p', { cls: 'hr-stat-detail', text: `${unlockedCount} of ${REGISTRY.length} unlocked` });
        const shelf = container.createDiv('hr-trophies');
        const row = shelf.createDiv('hr-trophy-row');
        const detail = container.createDiv('hr-trophy-detail');
        const rows = REGISTRY.map(a => {
            const unlocked = ach.isUnlocked(a.id);
            const [value, target] = a.id === 'completionist'
                ? [others.filter(o => ach.isUnlocked(o.id)).length, others.length]
                : GOALS[a.id](snapshot, vault);
            const ratio = unlocked ? 1 : Math.max(0, Math.min(1, (Number(value) || 0) / target));
            return { a, unlocked, value: Number(value) || 0, target, ratio };
        }).filter(item => !item.a.hidden || item.unlocked || item.ratio > 0);
        rows.sort((x, y) => (y.unlocked - x.unlocked) || (y.ratio - x.ratio));
        const describe = ({ a, unlocked, value, target, ratio }) => `${a.label} — ${a.desc} · ${unlocked ? 'unlocked'
            : ratio >= 1 ? 'unlocks on next check' : `${value.toLocaleString()} / ${target.toLocaleString()}`}`;
        rows.forEach(item => {
            const { a, unlocked, ratio } = item;
            const tile = row.createEl('button', { cls: `hr-trophy hr-ach-${a.rarity}${unlocked ? ' is-unlocked' : ''}`,
                attr: { type: 'button', 'aria-label': describe(item) } });
            const icon = tile.createDiv('hr-trophy-icon');
            icon.innerHTML = ICON[a.rarity];
            if (!unlocked) icon.style.setProperty('--hr-trophy-fill', `${Math.round(ratio * 100)}%`);
            tile.createSpan({ cls: 'hr-trophy-badge', text: unlocked ? '✓' : `${Math.floor(ratio * 100)}` });
            tile.createSpan({ cls: 'hr-trophy-name', text: a.label });
            tile.addEventListener('click', () => {
                row.querySelectorAll('.is-selected').forEach(el => el.removeClass('is-selected'));
                tile.addClass('is-selected');
                detail.setText(describe(item));
            });
        });
        const more = shelf.createEl('button', { cls: 'hr-trophy-more', text: '»', attr: { type: 'button', 'aria-label': 'Scroll achievements' } });
        more.addEventListener('click', () => row.scrollBy({ left: row.clientWidth * .8, behavior: 'smooth' }));
        const updateMore = () => more.toggleClass('is-hidden', row.scrollLeft + row.clientWidth >= row.scrollWidth - 4);
        row.addEventListener('scroll', updateMore, { passive: true });
        window.requestAnimationFrame(updateMore);
        detail.setText('Tap an achievement for details. Badges show % progress.');
        container.createEl('p', {
            text: 'Reflection achievements count notes with habitReflection: true and a habit: [[Habit note]] property.',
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
    get logTemplate() {
        return String(this.plugin.settings.revisionErrorLogPath || '').trim().replace(/^\/+/, '');
    }
    onOpen() {
        this.modalEl.addClass('hr-revision-score-modal');
        const el = this.contentEl;
        el.createEl('h3', { cls: 'hr-rev-title', text: '📝 Revision score' });

        const score = el.createDiv('hr-rev-card hr-rev-score');
        const number = (placeholder, label, min) => {
            const input = score.createEl('input', { cls: 'hr-rev-mark', attr: { type: 'number', inputmode: 'numeric', min, step: '1', placeholder, 'aria-label': label } });
            input.addEventListener('input', () => this._updateErrorVisibility());
            return input;
        };
        this.scoredInput = number('8', 'Marks scored', '0');
        score.createSpan({ cls: 'hr-rev-sep', text: '/' });
        this.completedInput = number('10', 'Total marks', '1');
        score.createSpan({ cls: 'hr-rev-unit', text: 'marks' });

        this.errorSection = el.createDiv('hr-revision-error-section');
        const subjectRow = this.errorSection.createDiv('hr-rev-card hr-rev-subject');
        subjectRow.createSpan({ cls: 'hr-rev-label', text: 'Subject' });
        this.subjectSelect = subjectRow.createEl('select', { cls: 'dropdown', attr: { 'aria-label': 'Subject' } });
        const subjects = this._subjects();
        if (!subjects.length) this.subjectSelect.createEl('option', { attr: { value: '' }, text: 'No subject folders found' });
        subjects.forEach(name => this.subjectSelect.createEl('option', { attr: { value: name }, text: name }));
        const last = this.plugin.runState?.lastRevisionSubject;
        if (subjects.includes(last)) this.subjectSelect.value = last;
        this.subjectSelect.addEventListener('change', () => this.errorRows.forEach(row => this._fillTopics(row)));

        this.errorRowsEl = this.errorSection.createDiv('hr-rev-mistakes');
        const add = this.errorSection.createEl('button', { cls: 'hr-rev-add', text: '+ Add mistake', attr: { type: 'button' } });
        add.addEventListener('click', () => this._addErrorRow());

        this.statusEl = el.createDiv('hr-revision-score-status');
        this.actions = el.createDiv('modal-button-container');
        this.saveButton = this.actions.createEl('button', { cls: 'mod-cta', text: 'Save' });
        this.saveButton.addEventListener('click', () => this._submit());
        this.actions.createEl('button', { text: 'Cancel' }).addEventListener('click', () => this.close());

        this._addErrorRow();
        this._updateErrorVisibility();
        this.scoredInput.focus();
    }
    _subjectRoot() {
        const parts = this.logTemplate.split('/');
        const index = parts.findIndex(part => part.includes('{subjectName}'));
        return index < 0 ? parts.slice(0, -1).join('/') : parts.slice(0, index).join('/');
    }
    _subjects() {
        const root = this._subjectRoot();
        if (!this.logTemplate.includes('{subjectName}')) return [root.split('/').pop() || 'General'];
        const prefix = root ? `${root}/` : '';
        return [...new Set(this.app.vault.getMarkdownFiles()
            .filter(file => file.path.startsWith(prefix))
            .map(file => file.path.slice(prefix.length))
            .filter(relative => relative.includes('/'))
            .map(relative => relative.split('/')[0]))].sort((a, b) => a.localeCompare(b));
    }
    _topics(subject) {
        const root = this._subjectRoot();
        const folder = `${this.logTemplate.includes('{subjectName}') ? [root, subject].filter(Boolean).join('/') : root}/notes`;
        return this.app.vault.getMarkdownFiles()
            .filter(file => file.path.slice(0, file.path.lastIndexOf('/')) === folder)
            .map(file => file.basename)
            .sort((a, b) => a.localeCompare(b));
    }
    _updateErrorVisibility() {
        const scored = Number(this.scoredInput.value);
        const completed = Number(this.completedInput.value);
        this.errorSection.classList.toggle('is-visible',
            this.scoredInput.value !== '' && Number.isFinite(scored) && Number.isFinite(completed) && completed > scored);
    }
    _fillTopics(row) {
        const current = row.topic.value;
        row.topic.empty();
        const topics = this._topics(this.subjectSelect.value);
        row.topic.createEl('option', { attr: { value: '' }, text: topics.length ? 'Topic' : 'No topic notes' });
        topics.forEach(name => row.topic.createEl('option', { attr: { value: name }, text: name }));
        if (topics.includes(current)) row.topic.value = current;
    }
    _addErrorRow() {
        const rowEl = this.errorRowsEl.createDiv('hr-rev-card hr-revision-error-row');
        const topic = rowEl.createEl('select', { cls: 'dropdown hr-rev-topic', attr: { 'aria-label': 'Topic' } });
        const type = rowEl.createEl('select', { cls: 'dropdown hr-rev-type', attr: { 'aria-label': 'Mistake type' } });
        [['knowledge', 'Knowledge'], ['wrong term', 'Wrong term'], ['method error', 'Method'], ['misread', 'Misread'], ['timing', 'Timing']]
            .forEach(([value, label]) => type.createEl('option', { attr: { value }, text: label }));
        const remove = rowEl.createEl('button', { cls: 'hr-rev-remove', text: '×', attr: { type: 'button', 'aria-label': 'Remove mistake' } });
        const fix = rowEl.createEl('input', { cls: 'hr-rev-fix', attr: { type: 'text', placeholder: 'Correction', 'aria-label': 'Mistake and correction' } });
        const row = { element: rowEl, topic, type, fix };
        remove.addEventListener('click', () => {
            if (this.errorRows.length <= 1) return;
            this.errorRows = this.errorRows.filter(item => item !== row);
            rowEl.remove();
        });
        this.errorRows.push(row);
        this._fillTopics(row);
    }
    _readErrors() {
        const subject = this.subjectSelect.value;
        return this.errorRows.map(row => ({
            subject,
            topic: row.topic.value,
            type: row.type.value,
            fix: row.fix.value.trim(),
        }));
    }
    async _submit() {
        const scored = Number(this.scoredInput.value);
        const completed = Number(this.completedInput.value);
        if (!Number.isSafeInteger(scored) || scored < 0
            || !Number.isSafeInteger(completed) || completed <= 0) {
            this.statusEl.setText('Enter whole-number marks; total marks must be above zero.');
            return;
        }
        if (scored > completed) {
            this.statusEl.setText('Marks scored cannot exceed total marks.');
            return;
        }
        const errors = scored < completed ? this._readErrors() : [];
        if (scored < completed && (!this.subjectSelect.value || errors.some(error => !error.topic || !error.fix))) {
            this.statusEl.setText('Choose a subject, and a topic and correction for each mistake.');
            this.errorSection.addClass('is-visible');
            return;
        }
        const buttons = () => this.contentEl.querySelectorAll('button');
        buttons().forEach(button => { button.disabled = true; });
        this.statusEl.setText(this.errorsSaved ? 'Saving score…' : 'Saving…');
        let result;
        try {
            result = await this.plugin._saveRevisionScore({
                scored, completed, errors,
                skipScore: Boolean(this.scoreSaved),
                skipErrors: Boolean(this.errorsSaved),
            });
        } catch (error) {
            console.error('[HabitRadar] unable to save revision score:', error);
            this.statusEl.setText('Could not save the revision score. Check the console for details.');
            buttons().forEach(button => { button.disabled = false; });
            return;
        }
        if (errors.length && result.errorsSaved && this.plugin.runState) {
            this.plugin.runState.lastRevisionSubject = this.subjectSelect.value;
            this.plugin._saveAll().catch(() => {});
        }
        if (result.scoreSaved) this.scoreSaved = true;
        if (result.errorsSaved) {
            this.errorsSaved = true;
            this.errorSection.querySelectorAll('input, select, button').forEach(element => { element.disabled = true; });
        }
        if (result.scoreSaved || result.errorsSaved) {
            this.scoredInput.disabled = true;
            this.completedInput.disabled = true;
        }
        if (result.errorsSaved && result.scoreSaved) { this.close(); return; }
        this.statusEl.setText(result.errorsSaved
            ? 'Mistakes are logged, but the score was not saved. Retry to save the score.'
            : 'Nothing was saved. Correct the issue and retry.');
        this.saveButton.textContent = 'Retry';
        this.actions.querySelectorAll('button').forEach(button => { button.disabled = false; });
    }
}

// Edit each habit in its own collapsible section.
class AllHabitsEditorModal extends Modal {
    constructor(app, plugin, files, onSaved, focusPath = null) {
        super(app);
        this.plugin = plugin;
        this.files  = files;
        this.onSaved = onSaved;
        this.focusPath = focusPath;
    }
    onOpen() {
        this.modalEl.addClass('habit-subedit-modal-all');
        this.contentEl.createEl('h2', { text: 'Sub-habits' });
        this.columnsEl = this.contentEl.createDiv({ cls: 'hr-cols' });
        this.columnsEl.createEl('p', { text: 'Loading sub-habits…' });
        this.saveStatus = this.contentEl.createDiv({ cls: 'habit-subedit-page-status', text: 'Loading sub-habits…' });
        this.loadSections().catch(error => {
            console.error('[HabitRadar] unable to load sub-habit editor:', error);
            this.columnsEl.empty();
            this.columnsEl.createEl('p', { text: 'Could not load sub-habits. Check the console for details.' });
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
        this.columnsEl.empty();
        this.editors = [];
        this._saveStates = new Map();
        this.files.forEach((file, index) => this._buildColumn(file, chainOptions, frontmatters[index]));
        this.updateSaveStatus();
        const focused = this.columnsEl.querySelector('.hr-col.is-focused');
        focused?.scrollIntoView?.({ inline: 'start', block: 'nearest' });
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
    // Title, icon and identity are saved straight to the habit's frontmatter.
    _buildHabitFields(col, file, fm) {
        const head = col.createDiv({ cls: 'hr-col-head' });
        const timers = {};
        const field = (key, cls, placeholder, value, normalize = v => v.trim()) => {
            const input = head.createEl('input', { cls, attr: { type: 'text', placeholder, 'aria-label': placeholder } });
            input.value = value;
            input.oninput = () => {
                clearTimeout(timers[key]);
                this.setSaveState(file, 'pending');
                timers[key] = setTimeout(async () => {
                    const next = normalize(input.value);
                    const ok = await safeProcessFrontMatter(this.app, file, f => {
                        if (next && !(key === 'title' && next === file.basename)) f[key] = next; else delete f[key];
                    });
                    this.setSaveState(file, ok ? 'saved' : 'error');
                    if (ok) this.onSaved?.();
                }, 600);
            };
            return input;
        };
        const top = head.createDiv({ cls: 'hr-col-title' });
        top.appendChild(field('icon', 'hr-col-icon', 'Icon', String(fm.icon || '')));
        top.appendChild(field('title', 'hr-col-name', 'Habit name', String(fm.title || file.basename)));
        const identity = head.createDiv({ cls: 'hr-col-identity' });
        identity.createSpan({ text: 'I am' });
        const seg = identity.createDiv({ cls: 'hr-seg', attr: { role: 'group', 'aria-label': 'I am' } });
        let current = identityKey(fm.identity);
        const buttons = Object.entries(IDENTITIES).map(([key, { label, icon }]) => {
            const button = seg.createEl('button', { cls: 'hr-seg-btn', text: `${icon} ${label}`, attr: { type: 'button' } });
            button.onclick = async () => {
                current = current === key ? '' : key;
                buttons.forEach(([k, b]) => { b.toggleClass('is-active', k === current); b.setAttribute('aria-pressed', String(k === current)); });
                this.setSaveState(file, 'saving');
                const ok = await safeProcessFrontMatter(this.app, file, f => {
                    if (current) f.identity = current; else delete f.identity;
                });
                this.setSaveState(file, ok ? 'saved' : 'error');
                if (ok) this.onSaved?.();
            };
            return [key, button];
        });
        buttons.forEach(([k, b]) => { b.toggleClass('is-active', k === current); b.setAttribute('aria-pressed', String(k === current)); });
    }
    _buildColumn(file, chainOptions, fm) {
        const col = this.columnsEl.createDiv({ cls: 'hr-col' + (file.path === this.focusPath ? ' is-focused' : '') });
        this._buildHabitFields(col, file, fm);
        const body = col.createDiv({ cls: 'hr-col-body' });
        const editor = new SubHabitEditor(this.app, this.plugin, file, body, () => this.onSaved?.(), chainOptions, fm, state => this.setSaveState(file, state));
        this.editors.push(editor);
        editor.mount();
    }
}

const TIME_KINDS = [['any', 'Any time'], ['at', 'At'], ['between', 'Between'], ['chain', 'After…']];
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

const cleanTime = value => {
    const text = String(value ?? '').trim();
    return isValidTime(text) ? padTime(text) : '';
};
const addMinutes = (time, minutes) => moment(time, 'HH:mm').add(minutes, 'minutes').format('HH:mm');

function timeKind(time) {
    const s = String(time || '').trim().toLowerCase();
    if (!s || s === 'any') return 'any';
    if (s === 'chain') return 'chain';
    return s.includes('-') ? 'between' : 'at';
}

function daysLabel(days) {
    const set = new Set(days);
    if (set.size === 7) return 'Every day';
    if (set.size === 5 && [1, 2, 3, 4, 5].every(d => set.has(d))) return 'Weekdays';
    if (set.size === 2 && set.has(0) && set.has(6)) return 'Weekends';
    return DAY_ORDER.filter(d => set.has(d)).map(d => WEEK_DAY_LABELS[d]).join(', ') || 'No days';
}

// One column of sub-habit cards: a summary line that opens into a grouped form.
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
                mode: normalizeSlotMode(s.mode),
                cue: s.cue || '',
                min: s.min || '',
            };
        });

        this.render();
    }

    render() {
        this.containerEl.empty();
        const list = this.containerEl.createDiv({ cls: 'hr-subs' });
        this.rows.forEach((row, i) => this.renderRow(list, row, i));
        const add = this.containerEl.createEl('button', { cls: 'hr-sub-add', text: '+ Add sub-habit' });
        add.onclick = () => {
            this.rows.push({
                origin: null, id: createSlotId(), name: '', time: 'any', days: [...WEEK_DAYS],
                actionType: 'none', actionValue: '', dependsOn: '', mode: '', cue: '', min: '', open: true,
            });
            this.render();
            this.queueAutosave();
        };
        this.refreshValidity();
    }

    _nnKey(row) { return `${this.file.path}::${row.id}`; }

    _isNonNegotiable(row) {
        return (this.plugin.settings.nonNegotiables || []).includes(this._nnKey(row));
    }

    async _setNonNegotiable(row, on) {
        const current = (this.plugin.settings.nonNegotiables || []).filter(key => key !== this._nnKey(row));
        if (on && current.length >= 3) {
            new Notice('Habit Radar: choose no more than three non-negotiables.');
            return false;
        }
        this.plugin.settings.nonNegotiables = on ? [...current, this._nnKey(row)] : current;
        await this.plugin.saveSettings();
        this.plugin._refreshDashboards();
        this.plugin._refreshProgressViews?.();
        return true;
    }

    _chainLabel(row) {
        if (!row.dependsOn) return 'after the previous sub-habit';
        const option = this.chainOptions.find(o => o.key === row.dependsOn);
        return option ? `after ${option.habit} · ${option.name}` : 'after a missing sub-habit';
    }

    _summary(row) {
        const kind = timeKind(row.time);
        const parts = [kind === 'any' ? 'Any time' : kind === 'chain' ? `⛓ ${this._chainLabel(row)}` : row.time, daysLabel(row.days)];
        if (row.mode === 'term') parts.push('term only');
        if (row.mode === 'break') parts.push('break only');
        if (row.cue) parts.push(`“${row.cue}”`);
        if (row.min) parts.push('2′');
        if (row.actionType !== 'none' && row.actionValue) parts.push(actionLabel(`${row.actionType}:`));
        if (this._isNonNegotiable(row)) parts.push('🎯');
        return parts.join(' · ');
    }

    renderRow(list, row, i) {
        const invalid = validateSlotTime(row.time) !== null || !row.days.length;
        const card = list.createDiv({ cls: 'hr-sub' + (row.open ? ' is-open' : '') + (invalid ? ' is-invalid' : '') });

        const head = card.createDiv({ cls: 'hr-sub-head' });
        if (Platform.isIosApp) {
            const move = head.createDiv({ cls: 'hr-sub-move' });
            [['↑', -1], ['↓', 1]].forEach(([text, step]) => {
                const button = move.createEl('button', { text, attr: { 'aria-label': step < 0 ? 'Move up' : 'Move down' } });
                button.disabled = i + step < 0 || i + step >= this.rows.length;
                button.onclick = () => { this._moveRow(i, i + step); this.queueAutosave(); };
            });
        } else {
            const handle = head.createSpan({ cls: 'hr-sub-handle', text: '⠿', attr: { draggable: 'true', 'aria-hidden': 'true' } });
            handle.ondragstart = e => { this._dragFrom = i; e.dataTransfer.effectAllowed = 'move'; card.addClass('dragging'); };
            handle.ondragend = () => card.removeClass('dragging');
            card.ondragover = e => { e.preventDefault(); card.addClass('drag-over'); };
            card.ondragleave = () => card.removeClass('drag-over');
            card.ondrop = e => {
                e.preventDefault();
                card.removeClass('drag-over');
                this._moveRow(this._dragFrom, i);
                this.queueAutosave();
            };
        }
        const toggle = head.createEl('button', { cls: 'hr-sub-toggle', attr: { 'aria-expanded': String(!!row.open) } });
        const title = toggle.createDiv({ cls: 'hr-sub-name', text: row.name || 'Untitled sub-habit' });
        const meta = toggle.createDiv({ cls: 'hr-sub-meta', text: this._summary(row) });
        const refreshSummary = () => {
            title.setText(row.name || 'Untitled sub-habit');
            meta.setText(this._summary(row));
            const bad = validateSlotTime(row.time) !== null || !row.days.length;
            card.toggleClass('is-invalid', bad);
        };
        toggle.onclick = () => { row.open = !row.open; this.render(); };
        if (!row.open) return;

        const form = card.createDiv({ cls: 'hr-sub-form' });
        const changed = () => { refreshSummary(); this.refreshValidity(); this.queueAutosave(); };
        const group = label => {
            const el = form.createDiv({ cls: 'hr-sub-group' });
            el.createDiv({ cls: 'hr-sub-group-label', text: label });
            return el;
        };
        const textInput = (parent, key, placeholder) => {
            const input = parent.createEl('input', { cls: 'hr-sub-input', attr: { type: 'text', placeholder } });
            input.value = row[key] || '';
            input.oninput = () => { row[key] = input.value; changed(); };
            return input;
        };

        textInput(form, 'name', 'Sub-habit name').addClass('hr-sub-input-name');

        const when = group('When');
        const kinds = when.createDiv({ cls: 'hr-seg', attr: { role: 'radiogroup' } });
        const kind = timeKind(row.time);
        TIME_KINDS.forEach(([value, text]) => {
            const button = kinds.createEl('button', { cls: 'hr-seg-btn' + (kind === value ? ' is-active' : ''), text,
                attr: { role: 'radio', 'aria-checked': String(kind === value) } });
            button.onclick = () => {
                if (value === kind) return;
                const [first] = String(row.time).split('-');
                const start = cleanTime(first) || '09:00';
                const end = start >= '23:00' ? '23:59' : addMinutes(start, 60);
                row.time = value === 'any' ? 'any' : value === 'chain' ? 'chain'
                    : value === 'at' ? start : `${start}-${end}`;
                if (value !== 'chain') row.dependsOn = '';
                this.render();
                this.queueAutosave();
            };
        });
        const timeRow = when.createDiv({ cls: 'hr-sub-line' });
        const timeInput = value => {
            const input = timeRow.createEl('input', { cls: 'hr-sub-time', attr: { type: 'time' } });
            input.value = cleanTime(value);
            return input;
        };
        if (kind === 'at') {
            const at = timeInput(row.time);
            at.onchange = () => { if (at.value) { row.time = at.value; changed(); } };
        } else if (kind === 'between') {
            const [from, to] = row.time.split('-');
            const start = timeInput(from);
            timeRow.createSpan({ text: 'to' });
            const end = timeInput(to);
            const err = when.createDiv({ cls: 'hr-sub-err', text: validateSlotTime(row.time) || '' });
            const update = () => { row.time = `${start.value}-${end.value}`; err.setText(validateSlotTime(row.time) || ''); changed(); };
            start.onchange = update;
            end.onchange = update;
        } else if (kind === 'chain') {
            const dependency = timeRow.createEl('select', { cls: 'hr-sub-select' });
            dependency.createEl('option', { text: 'The previous sub-habit here' }).value = '';
            this.chainOptions
                .filter(option => option.file.path !== this.file.path)
                .forEach(option => {
                    dependency.createEl('option', { text: `${option.icon} ${option.habit} · ${option.name}` }).value = option.key;
                });
            if (row.dependsOn && !this.chainOptions.some(option => option.key === row.dependsOn)) {
                dependency.createEl('option', { text: `Missing: ${row.dependsOn}` }).value = row.dependsOn;
            }
            dependency.value = row.dependsOn || '';
            dependency.onchange = () => { row.dependsOn = dependency.value; changed(); };
        }

        const days = when.createDiv({ cls: 'hr-days' });
        const dayButtons = new Map();
        DAY_ORDER.forEach(day => {
            const button = days.createEl('button', { cls: 'hr-day', text: WEEK_DAY_LABELS[day].slice(0, 2),
                attr: { 'aria-label': WEEK_DAY_LABELS[day] } });
            dayButtons.set(day, button);
            button.onclick = () => {
                row.days = row.days.includes(day) ? row.days.filter(d => d !== day) : [...row.days, day].sort();
                syncDays();
                changed();
            };
        });
        const presets = when.createDiv({ cls: 'hr-day-presets' });
        [['Every day', WEEK_DAYS], ['Weekdays', [1, 2, 3, 4, 5]], ['Weekends', [0, 6]]].forEach(([text, value]) => {
            presets.createEl('button', { cls: 'hr-chip-btn', text }).onclick = () => { row.days = [...value]; syncDays(); changed(); };
        });
        const syncDays = () => dayButtons.forEach((button, day) => {
            button.toggleClass('is-active', row.days.includes(day));
            button.setAttribute('aria-pressed', String(row.days.includes(day)));
        });
        syncDays();

        const easier = group('Make it easier');
        [['cue', 'Cue', 'after coffee, at my desk'], ['min', '2-minute', 'read 1 page']].forEach(([key, label, placeholder]) => {
            const line = easier.createEl('label', { cls: 'hr-sub-line' });
            line.createSpan({ cls: 'hr-sub-line-label', text: label });
            textInput(line, key, placeholder);
        });

        const tap = group('On tap');
        const actRow = tap.createDiv({ cls: 'hr-sub-line' });
        const sel = actRow.createEl('select', { cls: 'hr-sub-select' });
        [['none', 'Nothing'], ['url', 'Open website'], ['note', 'Open note'], ['cmd', 'Run command']].forEach(([v, t]) => {
            sel.createEl('option', { text: t }).value = v;
        });
        sel.value = row.actionType || 'none';
        const val = actRow.createEl('input', { cls: 'hr-sub-input', attr: { type: 'text' } });
        val.value = row.actionValue || '';
        val.oninput = () => { row.actionValue = val.value; changed(); };
        const pick = actRow.createEl('button', { text: 'Pick…' });
        pick.onclick = () => {
            const done = value => { row.actionValue = value; val.value = value; changed(); };
            if (row.actionType === 'note') new NoteSuggestModal(this.app, f => done(f.path.replace(/\.md$/i, ''))).open();
            else if (row.actionType === 'cmd') new CommandSuggestModal(this.app, c => done(c.id)).open();
        };
        const syncAction = () => {
            row.actionType = sel.value;
            val.toggle(sel.value !== 'none');
            val.placeholder = sel.value === 'url' ? 'https://…' : sel.value === 'note' ? 'Note name' : 'command-id';
            pick.toggle(sel.value === 'note' || sel.value === 'cmd');
        };
        sel.onchange = () => { syncAction(); changed(); };
        syncAction();

        const advanced = group('Advanced');
        const modeRow = advanced.createEl('label', { cls: 'hr-sub-line' });
        modeRow.createSpan({ text: 'Active in' });
        const modeSelect = modeRow.createEl('select', { cls: 'hr-sub-select' });
        [['', 'Term and break'], ['term', 'Term only'], ['break', 'Term break only']].forEach(([value, text]) => {
            modeSelect.createEl('option', { text }).value = value;
        });
        modeSelect.value = row.mode || '';
        modeSelect.onchange = () => { row.mode = modeSelect.value; changed(); };
        const nnRow = advanced.createEl('label', { cls: 'hr-sub-line' });
        const nn = nnRow.createEl('input', { attr: { type: 'checkbox' } });
        nn.checked = this._isNonNegotiable(row);
        nnRow.createSpan({ text: 'Non-negotiable 🎯 (up to three across all habits)' });
        nn.onchange = async () => {
            if (!(await this._setNonNegotiable(row, nn.checked))) nn.checked = !nn.checked;
            refreshSummary();
        };

        const del = form.createEl('button', { cls: 'hr-sub-del mod-warning', text: 'Delete sub-habit' });
        del.disabled = this.rows.length <= 1;
        del.onclick = () => {
            if (this.rows.length <= 1) return;
            this.rows.splice(i, 1);
            this.render();
            this.queueAutosave();
        };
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
        this._widgetGuard = new Set(); // habit paths with a check-in in progress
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
            return path === folder || isInHabitFolder(path, folder);
        };
        const refreshChangedHabit = file => {
            if (!file?.path || !isHabitPath(file.path)) return;
            this._queueRefresh();
        };
        this.registerEvent(this.app.vault.on('modify', refreshChangedHabit));
        this.registerEvent(this.app.vault.on('create', refreshChangedHabit));
        this.registerEvent(this.app.vault.on('delete', refreshChangedHabit));
        this.registerEvent(this.app.metadataCache.on('changed', (file, _data, cache) => {
            refreshChangedHabit(file);
            this._dailyNoteChanged(file, cache);
        }));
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
            id: 'toggle-term-break',
            name: 'Toggle term break mode',
            callback: () => this._setTermBreak(!isTermBreakOn()).catch(error => {
                console.error('[HabitRadar] unable to toggle term break mode:', error);
                new Notice('Habit Radar: could not update term break mode.');
            }),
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
            id: 'reflect-on-habit',
            name: 'Reflect on habit…',
            callback: () => this._openReflectionPicker(),
        });
        this.addCommand({
            id: 'weekly-review',
            name: 'Create weekly review',
            callback: () => this._createWeeklyReview().catch(error => {
                console.error('[HabitRadar] weekly review failed:', error);
                new Notice('Habit Radar: could not create the weekly review.');
            }),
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
                if (params.open === '1') { await this._openDashboard(); return; }
                new Notice('Habit Radar: protocol URL requires a habit parameter.');
                return;
            }
            await this.checkinSubHabit(params.habit, params.sub);
            if (params.open === '1') await this._openDashboard();
        });
        // For other plugins: app.plugins.plugins['habit-radar'].api
        this.api = {
            version: 1,
            getDailyCompletion: dates => this._dailyCompletion(dates),
        };
        this.app.workspace.onLayoutReady(() => { if (this._oneLine()) this._refreshDashboards(); });
        this.app.workspace.onLayoutReady(() => this._shortenSlotIds().catch(error => {
            console.error('[HabitRadar] could not shorten sub-habit IDs:', error);
        }));
        this._setupNonNegotiables();
        this._setupNudges();
        this._runDailyPython().catch(error => console.error('[HabitRadar] daily Python script check failed:', error));
    }

    onunload() {
        window.clearTimeout(this._refreshTimer);
        this._oneLineUnsubscribe?.();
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
        delete this.settings.journalPath;
        delete this.settings.journalLine;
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
        this.settings.termBreakManual = this.settings.termBreakManual === true;
        if (this._syncTermBreak()) evidenceNeedsSave = true;
        if (evidenceNeedsSave) await this._saveAll();
    }

    // Pushes term break settings into the shared state used by slot parsing and
    // records manual break days so past days are scheduled correctly. Returns
    // whether run state changed.
    _syncTermBreak() {
        _termBreak.manual = this.settings.termBreakManual === true;
        _termBreak.ranges = parseBreakRanges(this.settings.termBreakRanges).ranges;
        const today = hrNow().format(DATE_FMT);
        const cutoff = hrNow().subtract(BITMAP_WINDOW_DAYS, 'days').format(DATE_FMT);
        const before = Array.isArray(this.runState.termBreakDates) ? this.runState.termBreakDates : [];
        const dates = new Set(before.filter(date => typeof date === 'string' && date >= cutoff));
        if (_termBreak.manual) dates.add(today);
        else dates.delete(today);
        _termBreak.dates = dates;
        const next = [...dates].sort();
        if (JSON.stringify(next) === JSON.stringify(before)) return false;
        this.runState.termBreakDates = next;
        return true;
    }

    _applyBreakTint(el) {
        const on = isTermBreakOn();
        el.toggleClass('hr-term-break', on);
        if (on) el.style.setProperty('--hr-break-bg', this.settings.termBreakColor || DEFAULT_SETTINGS.termBreakColor);
        else el.style.removeProperty('--hr-break-bg');
    }

    async _setTermBreak(on) {
        const today = hrNow().format(DATE_FMT);
        const range = breakRangeFor(today);
        if (!on && range) {
            new Notice(`Habit Radar: term break is scheduled until ${range.end}. Edit the break dates in settings to end it early.`);
            return;
        }
        this.settings.termBreakManual = on;
        await this.saveSettings();
        this._refreshDashboards();
        this._refreshProgressViews();
        this.settingsTab?.display();
        new Notice(`Habit Radar: term break mode ${on ? 'on, showing break sub-habits' : 'off, back to term sub-habits'}.`);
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
        this._syncTermBreak();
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
        if (liveState.graceRestored) {
            delete liveState.graceRestored;
            await this.reportStreakRestored(`grace:${habit.file.path}:${habit.todayKey}`)
                .catch(error => console.error('[HabitRadar] could not record grace day:', error));
        }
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
                    if (!habitScheduledOn(habit, day)) continue;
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
        if (leaf.view instanceof HabitProgressView) { leaf.view._animateNext = true; await leaf.view._render(); }
    }

    // Re-render every open dashboard (e.g. after a headless widget check-in).
    _refreshDashboards() {
        this._refreshCooldownSettingLocks();
        this._refreshStatusBar();
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DASHBOARD)) {
            if (leaf.view instanceof HabitDashboardView) {
                leaf.view.requestRender();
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
            if (this._syncTermBreak()) await this._saveAll();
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

    _notifyCheckin(title, description, undo = null, xpBar = null) {
        if (this.achievements) {
            this.achievements.notify(title, description, undo, xpBar);
            return;
        }
        if (xpBar) description = `+${xpBar.earned.toFixed(1)} XP · ${description}`;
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
            compactHabitFrontmatter(fm);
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
        // Otherwise the undone slot still counts as a completed non-negotiable today.
        const evidence = this.runState.achievementEvidence.nonNegotiableDates;
        h.slots.forEach((slot, index) => {
            const key = `${h.file.path}::${slot.id}`;
            if (!evidence[key] || before.slotsDoneToday.includes(slotKey(slot, index))) return;
            evidence[key] = evidence[key].filter(date => date !== h.todayKey);
        });
        await this.saveHabitBackup(h.file.path, habitBackupPayload(h, before));
        this._refreshDashboards();
        new Notice(`Habit Radar: check-in undone for ${h.label}.`, 3000);
    }

    async _migrateCrossHabitChainReferences(oldPath, newPath) {
        const filePrefix = `${oldPath}::`;
        const folderPrefix = `${oldPath.replace(/\/+$/, '')}/`;
        let pathsChanged = false;
        // Move saved progress first: saving settings prunes evidence for unselected paths.
        const movePath = value => value === oldPath ? newPath
            : value.startsWith(filePrefix) ? `${newPath}::${value.slice(filePrefix.length)}`
                : value.startsWith(folderPrefix) ? `${newPath}/${value.slice(folderPrefix.length)}` : value;
        for (const store of [this.habitBackups, this.runState.achievementEvidence.nonNegotiableDates]) {
            for (const key of Object.keys(store)) {
                const moved = movePath(key);
                if (moved === key) continue;
                store[moved] = store[key];
                delete store[key];
                pathsChanged = true;
            }
        }
        if (Array.isArray(this.runState.dailyComboPaths)) {
            this.runState.dailyComboPaths = this.runState.dailyComboPaths.map(movePath);
        }
        this.settings.nonNegotiables = (this.settings.nonNegotiables || []).map(value => {
            if (value.startsWith(filePrefix)) {
                pathsChanged = true;
                return `${newPath}::${value.slice(filePrefix.length)}`;
            }
            if (value.startsWith(folderPrefix)) {
                pathsChanged = true;
                return `${newPath}/${value.slice(folderPrefix.length)}`;
            }
            return value;
        });
        if (pathsChanged) await this.saveSettings();
        const files = this.app.vault.getMarkdownFiles()
            .filter(file => isInHabitFolder(file.path, this.settings.habitFolder));
        for (const file of files) {
            const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
            const cachedDependencies = [
                ...(Array.isArray(frontmatter.subDependsOn) ? frontmatter.subDependsOn : []),
                ...slotRecords(frontmatter).map(record => record.dependsOn),
            ];
            if (!cachedDependencies.some(value => typeof value === 'string'
                && (value.startsWith(filePrefix) || value.startsWith(folderPrefix)))) continue;
            const ok = await safeProcessFrontMatter(this.app, file, fm => {
                const rewrite = value => {
                    return typeof value === 'string' ? movePath(value) : value;
                };
                if (Array.isArray(fm.subDependsOn)) fm.subDependsOn = fm.subDependsOn.map(rewrite);
                if (Array.isArray(fm.subHabits) && !Array.isArray(fm.plannedTime)) {
                    fm.subHabits = slotRecords(fm).map(record => serializeSlot(compactSlot({
                        ...record, id: record.id || createSlotId(), dependsOn: rewrite(record.dependsOn),
                    })));
                }
            });
            if (!ok) {
                new Notice(`Habit Radar: could not update cross-habit chain links in ${file.basename}.`);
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

        if (!h.todayActive) {
            new Notice(`Habit Radar: ${h.label} has nothing scheduled today.`);
            return false;
        }

        // Resolve which slot to complete.
        let idx = 0;
        const selRaw = (selector ?? '').toString().trim();
        if (selRaw) {
            const asNum = Number(selRaw);
            if (Number.isInteger(asNum)) {
                idx = asNum - 1;
            } else {
                const names = h.slots.map(sl => (sl.name || '').toLowerCase());
                idx = names.indexOf(selRaw.toLowerCase());
                if (idx < 0) idx = names.findIndex(name => name.includes(selRaw.toLowerCase()));
            }
            if (!h.slots[idx]) {
                new Notice(`Habit Radar: no sub-habit matching "${selRaw}" in ${h.label} today.`);
                return false;
            }
        }

        return this._performCheckin(habits, h, idx);
    }

    async _performCheckin(habits, h, idx, penalty = false) {
        const slot = h.slots[idx] ?? h.slots[0] ?? { type: 'any' };
        if (this._checkinLocked()) return false;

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
            this._focusHabitPath(habits);
            const reward = applyCheckin(h, liveState, penalty, this._waterMultiplier(), chainMult, comboBonus, this._revisionMultiplier(), this._focusMultiplier(h));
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
            const milestone = (h.identity ? ` · +1 vote · ${identityLabel(h.identity)}` : '')
                + (reward.achievement ? ` · 🏅 ${reward.achievement}-day streak` : '');
            this._notifyCheckin(`${h.icon} ${label}`, `${formatXPBreakdown(reward)} · ${progress}${milestone}`,
                () => this._undoCheckin(h, before, finished), xpBarData(before, liveState, earned));
            return true;
        } finally {
            this._widgetGuard.delete(h.file.path);
        }
    }

    // ── Sub-habit editor ───────────────────────────────────────────
    // Opens one modal listing every habit's sub-habits, each in its own
    // collapsible section (independent Save per habit).
    async _editSubHabits(focusPath = null) {
        await this.metadataReady;
        const folder = this.settings.habitFolder;
        const files = this.app.vault.getMarkdownFiles().filter(f => isInHabitFolder(f.path, folder));
        if (!files.length) { new Notice('Habit Radar: no habit files found in ' + folder); return; }
        files.sort((a, b) => {
            const ta = this.app.metadataCache.getFileCache(a)?.frontmatter?.title || a.basename;
            const tb = this.app.metadataCache.getFileCache(b)?.frontmatter?.title || b.basename;
            return ta.localeCompare(tb);
        });
        const modal = new AllHabitsEditorModal(this.app, this, files, () => {
            this._refreshDashboards();
        }, focusPath);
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

        const used = new Set(rows.map(row => row.id).filter(isShortSlotId));
        rows.forEach(row => {
            if (isShortSlotId(row.id)) return;
            row.previousId = row.id;
            row.id = shortSlotId(row.name, used);
        });

        const doneSet = new Set(oldSlotsDone);
        const newDone = stillToday
            ? rows.filter(row => row.origin != null && doneSet.has(oldKeyFor(row.origin))).map(row => row.id)
            : [];

        const definitions = rows.map(row => compactSlot({
            id: row.id || createSlotId(),
            name: row.name.trim(),
            time: normalizeSlotTime(row.time),
            days: row.days,
            action: row.actionType && row.actionType !== 'none' && row.actionValue
                ? `${row.actionType}:${row.actionValue}` : '',
            dependsOn: row.time.trim().toLowerCase() === 'chain' ? row.dependsOn : '',
            mode: row.mode,
            cue: String(row.cue || '').trim(),
            min: String(row.min || '').trim(),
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
            fm.subHabits = definitions.map(serializeSlot);
            delete fm.plannedTime;
            delete fm.subAction;
            delete fm.slotIds;
            delete fm.subDependsOn;
            delete fm.subHabitDays;
            if (stillToday) { fm.slotsDoneToday = newDone; fm.timesTodayDate = todayKey; }
            compactHabitFrontmatter(fm);
        });
        if (!ok) { new Notice('Habit Radar: could not save sub-habits, try again.'); return false; }
        const prefix = `${file.path}::`;
        const selected = (this.settings.nonNegotiables || []).filter(Boolean);
        const migrated = [];
        for (const entry of selected) {
            if (!entry.startsWith(prefix)) { migrated.push(entry); continue; }
            const ref = entry.slice(prefix.length);
            const oldIndex = /^\d+$/.test(ref) ? Number(ref) : oldSlots.findIndex(slot => slot.id === ref);
            const row = (oldIndex >= 0 && rows.find(candidate => candidate.origin === oldIndex))
                || rows.find(candidate => candidate.id === ref || candidate.previousId === ref);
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
    // The overrides only cover the gap until the cache catches up with a write;
    // after that the note itself is the source, including manual and synced edits.
    _dailyNoteChanged(file, cache) {
        if (file?.path !== this._dailyNotePath()) return;
        const s = this.settings, fm = cache?.frontmatter ?? {};
        const values = JSON.stringify([file.path, fm[s.waterProperty],
            fm[s.revisionScoredProperty], fm[s.revisionCompletedProperty]]);
        const hadOverride = Boolean(this._waterOverride || this._revisionOverride);
        this._waterOverride = null;
        this._revisionOverride = null;
        if (!hadOverride && values === this._dailyNoteValues) return;
        this._dailyNoteValues = values;
        this._queueRefresh();
    }
    _openRevisionScoreModal() { new RevisionScoreModal(this.app, this).open(); }
    async _saveRevisionScore({
                                 scored: score, completed: possible, errors,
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
            const logTemplate = String(this.settings.revisionErrorLogPath || '').trim().replace(/^\/+/, '');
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
        const mult = 1 + scored / 100;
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
    // One Line a Day is a separate plugin; everything that uses it is off unless it's enabled.
    _oneLine() {
        const plugin = this.app.plugins?.plugins?.['one-line-a-day'];
        if (!plugin?.store || typeof plugin.store.get !== 'function') return null;
        if (this._oneLineStore !== plugin.store && typeof plugin.store.subscribe === 'function') {
            this._oneLineUnsubscribe?.();
            this._oneLineStore = plugin.store;
            let locked = null;
            const check = () => {
                const now = this._morningLineMissing();
                if (now !== locked) { locked = now; this._refreshDashboards(); }
            };
            const offs = [plugin.store.subscribe(check), plugin.store.onReady?.(check)];
            this._oneLineUnsubscribe = () => offs.forEach(off => off?.());
        }
        return plugin;
    }
    _morningLineMissing() {
        if (this.settings.requireMorningLine === false) return false;
        const plugin = this._oneLine();
        if (!plugin || plugin.store.ready === false) return false;
        const date = typeof plugin.today === 'function' ? plugin.today() : hrNow().format(DATE_FMT);
        return !String(plugin.store.get(date)?.morning ?? '').trim();
    }
    _writeMorningLine() {
        this.app.commands.executeCommandById('one-line-a-day:write-morning');
    }
    // True (after telling the user) when check-ins are locked until the morning line is written.
    _checkinLocked() {
        if (!this._morningLineMissing()) return false;
        this._showNudge(['☀ Morning line first', 'Write this morning\'s line in One Line a Day to unlock check-ins.'], [
            { text: 'Write morning line', run: () => this._writeMorningLine() },
        ], 8000);
        return true;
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
    // Chosen once a day so the bonus doesn't move to another habit mid-day.
    _focusHabitPath(habits) {
        const today = hrNow().format(DATE_FMT);
        const stored = this.runState.focusHabit;
        if (stored?.date === today || !habits) return stored?.date === today ? stored.path : null;
        const path = pickFocusHabit(habits)?.file.path ?? null;
        this.runState.focusHabit = { date: today, path };
        this._saveAll().catch(error => console.error('[HabitRadar] unable to save focus habit:', error));
        return path;
    }
    _focusMultiplier(h) { return this._focusHabitPath() === h.file.path ? FOCUS_MULTIPLIER : 1; }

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
            // slotsDoneToday is cleared after midnight; the check-in log keeps past days.
            const logged = this.runState.achievementEvidence?.nonNegotiableDates?.[`${h.file.path}::${activeSlot.id}`] || [];
            return {
                key: entry,
                label: `${h.label} · ${activeSlot.name || `part ${idx + 1}`}`,
                done: h.slotsDoneToday.includes(slotKey(activeSlot, idx)) || logged.includes(h.todayKey),
                notDue: !h.todayActive,
            };
        });
        // A deleted sub-habit can't be completed, so it doesn't count.
        const due = items.filter(item => !item.notDue && !item.missing);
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
            if (c.slot.cue) tags.push(c.slot.cue);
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

    // One-off: replace long generated sub-habit IDs with short ones, everywhere they're referenced.
    async _shortenSlotIds() {
        if (this.runState.slotIdsShortened) return;
        await this.metadataReady;
        await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        const files = this.app.vault.getMarkdownFiles().filter(file => isInHabitFolder(file.path, this.settings.habitFolder));
        const renames = new Map();
        for (const file of files) {
            const records = slotRecords(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {});
            const used = new Set(records.map(record => record.id).filter(isShortSlotId));
            records.filter(record => record.id && !isShortSlotId(record.id))
                .forEach(record => renames.set(`${file.path}::${record.id}`, `${file.path}::${shortSlotId(record.name, used)}`));
        }
        const rename = key => renames.get(key) ?? key;
        const localId = (path, id) => rename(`${path}::${id}`).slice(path.length + 2);
        for (const file of files) {
            const cached = slotRecords(this.app.metadataCache.getFileCache(file)?.frontmatter ?? {});
            if (!cached.some(record => renames.has(`${file.path}::${record.id}`) || renames.has(record.dependsOn))) continue;
            const ok = await safeProcessFrontMatter(this.app, file, f => {
                f.subHabits = slotRecords(f).map(record => serializeSlot(compactSlot({
                    ...record,
                    id: localId(file.path, record.id),
                    dependsOn: record.dependsOn ? rename(record.dependsOn) : '',
                })));
                if (Array.isArray(f.slotsDoneToday)) f.slotsDoneToday = f.slotsDoneToday.map(id => localId(file.path, id));
            });
            if (!ok) return;
        }
        if (renames.size) {
            this.settings.nonNegotiables = (this.settings.nonNegotiables || []).map(rename);
            const evidence = this.runState.achievementEvidence;
            if (evidence?.nonNegotiableDates) {
                evidence.nonNegotiableDates = Object.fromEntries(
                    Object.entries(evidence.nonNegotiableDates).map(([key, dates]) => [rename(key), dates]));
            }
            if (Array.isArray(this.runState.remindedSlots)) this.runState.remindedSlots = this.runState.remindedSlots.map(rename);
            await this.saveSettings();
        }
        this.runState.slotIdsShortened = true;
        await this._saveAll();
        if (renames.size) this._refreshDashboards();
    }

    // Completion for each YYYY-MM-DD date, the same numbers as the dashboard's daily ring.
    async _dailyCompletion(dates) {
        await this.metadataReady;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        const result = {};
        for (const date of [dates].flat()) {
            const day = moment(date, DATE_FMT, true);
            if (day.isValid()) result[date] = completionOn(habits, day);
        }
        return result;
    }

    // ── Reflection and weekly review ───────────────────────────────
    async _openReflectionPicker() {
        await this.metadataReady;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        if (!habits.length) { new Notice('Habit Radar: no habits found.'); return; }
        const items = habits
            .sort((a, b) => a.label.localeCompare(b.label))
            .map(h => ({ h, text: `${h.icon} ${h.label}` }));
        const modal = new QuickCheckinModal(this.app, items, item => this._createReflection(item.h).catch(error => {
            console.error('[HabitRadar] reflection note failed:', error);
            new Notice('Habit Radar: could not create the reflection note.');
        }));
        modal.setPlaceholder('Reflect on which habit?');
        modal.open();
    }

    async _ensureFolder(folder) {
        const path = normalizeVaultPath(folder);
        if (!path || this.app.vault.getAbstractFileByPath(path)) return path;
        await this.app.vault.createFolder(path).catch(() => {});
        return path;
    }

    async _openOrCreate(path, content) {
        let file = this.app.vault.getAbstractFileByPath(path);
        if (!file) file = await this.app.vault.create(path, content);
        await this.app.workspace.getLeaf(true).openFile(file);
        return file;
    }

    async _createReflection(h) {
        const today = hrNow();
        const folder = await this._ensureFolder(this.settings.reflectionFolder || 'Reflections');
        const name = `${today.format(DATE_FMT)} ${h.label}`.replace(/[\\/:*?"<>|#^[\]]/g, '');
        const path = `${folder ? `${folder}/` : ''}${name}.md`;
        const link = h.file.path.replace(/\.md$/i, '');
        const month = rateBetween(h, today.clone().startOf('month'), today.clone().subtract(1, 'day'));
        const lines = [
            '---',
            'habitReflection: true',
            `habit: "[[${link}|${h.label}]]"`,
            `date: ${today.format(DATE_FMT)}`,
            '---',
            `# ${h.icon} ${h.label}: reflection`,
            '',
            `Streak ${h.streak} · best ${h.streakBest} · ${h.totalCompletions} reps · this month ${month.completed}/${month.scheduled} days`
                + (h.identity ? ` · I am: ${identityLabel(h.identity)}` : ''),
            '',
            '## What made it easy?',
            '',
            '## What got in the way?',
            '',
            '## One change to make it more obvious, attractive, easy or satisfying',
            '',
        ];
        await this._openOrCreate(path, lines.join('\n'));
    }

    _weekRange(now = hrNow()) {
        const start = now.clone().startOf('isoWeek');
        return { start, end: start.clone().endOf('isoWeek').startOf('day'), key: now.format('GGGG-[W]WW') };
    }

    _weeklyReviewPath(key) {
        const folder = normalizeVaultPath(this.settings.reviewFolder || 'Reviews');
        return `${folder ? `${folder}/` : ''}${key}.md`;
    }

    async _createWeeklyReview() {
        await this.metadataReady;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups);
        const today = hrNow().startOf('day');
        const { start, end, key } = this._weekRange(today);
        const path = this._weeklyReviewPath(key);
        if (this.app.vault.getAbstractFileByPath(path)) { await this._openOrCreate(path, ''); return; }
        await this._ensureFolder(this.settings.reviewFolder || 'Reviews');
        const last = moment.min(today, end);
        const rows = habits.map(h => ({ h, ...rateBetween(h, start, last) }))
            .filter(row => row.scheduled > 0)
            .sort((a, b) => b.rate - a.rate);
        const scheduled = rows.reduce((sum, row) => sum + row.scheduled, 0);
        const completed = rows.reduce((sum, row) => sum + row.completed, 0);
        const rate = scheduled ? Math.round(completed / scheduled * 100) : 0;
        let perfect = 0;
        for (let day = start.clone(); day.isSameOrBefore(last, 'day'); day.add(1, 'day')) {
            const due = habits.filter(h => habitScheduledOn(h, day));
            if (due.length && due.every(h => h.instanceSet.has(day.format(DATE_FMT)))) perfect++;
        }
        const graceDays = habits.filter(h => h.graceUsed && !moment(h.graceUsed, DATE_FMT).isBefore(start, 'day'));
        const focus = habits.find(h => h.file.path === this._focusHabitPath(habits));
        const votes = identityVotes(habits, start, last).filter(([, count]) => count > 0);
        const journal = this._journalDays(start, last);
        const lines = [
            '---',
            'weeklyReview: true',
            `week: ${key}`,
            '---',
            `# Week ${start.format('W')} review · ${start.format('D MMM')} – ${end.format('D MMM YYYY')}`,
            '',
            '| Habit | Done | Rate |',
            '| --- | --- | --- |',
            ...rows.map(row => `| ${row.h.icon} [[${row.h.file.path.replace(/\.md$/i, '')}\\|${row.h.label}]] | ${row.completed}/${row.scheduled} | ${Math.round(row.rate * 100)}% |`),
            '',
            `**Overall:** ${completed}/${scheduled} (${rate}%) · perfect days ${perfect}`
                + (graceDays.length ? ` · grace days used: ${graceDays.map(h => h.label).join(', ')}` : ''),
            ...(focus ? [`**Focus habit:** ${focus.icon} ${focus.label}`] : []),
            ...(votes.length ? [`**Votes:** ${votes.map(([identity, count]) => `${identity} ${count}`).join(' · ')}`] : []),
            ...(journal.length ? ['', '## Journal', '', ...journal.map(entry => `- **${entry.day.format('ddd D')}**${entry.highlight ? ' ⭐' : ''}`
                + [entry.morning && ` ☀️ ${entry.morning}`, entry.evening && ` 🌙 ${entry.evening}`].filter(Boolean).join(' ·'))] : []),
            '',
            '## What worked?',
            '',
            '## What got in the way?',
            '',
            '## One change for next week',
            '',
        ];
        await this._openOrCreate(path, lines.join('\n'));
        this.runState.weeklyReviewDone = key;
        await this._saveAll();
    }

    // Morning and evening lines from the One Line a Day plugin, if it's enabled.
    _journalDays(start, end) {
        if (this.settings.includeJournalInReview === false) return [];
        const store = this._oneLine()?.store;
        if (!store?.ready || typeof store.get !== 'function') return [];
        const days = [];
        for (let day = start.clone(); day.isSameOrBefore(end, 'day'); day.add(1, 'day')) {
            const entry = store.get(day.format(DATE_FMT));
            if (entry && (entry.morning || entry.evening)) days.push({ day: day.clone(), ...entry });
        }
        return days;
    }

    // Sunday from 18:00, once per week, until the review exists.
    _nudgeWeeklyReview() {
        const now = hrNow();
        if (now.isoWeekday() !== 7 || now.hours() < 18) return false;
        const { key } = this._weekRange(now);
        if (this.runState.weeklyReviewNudged === key || this.runState.weeklyReviewDone === key) return false;
        this.runState.weeklyReviewNudged = key;
        if (this.app.vault.getAbstractFileByPath(this._weeklyReviewPath(key))) return true;
        this._showNudge(['🗓️ Weekly review', 'A quick look back at this week\'s habits.'], [
            { text: 'Create review', run: () => this._createWeeklyReview() },
        ], 20000);
        return true;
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
        if (this.settings.weeklyReviewReminder) changed = this._nudgeWeeklyReview() || changed;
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
                [`⏰ ${c.h.icon} ${c.h.label} · ${c.name}`,
                    c.slot.cue ? `${c.slot.raw} · ${c.slot.cue} → ${c.name}` : `Its window is open now (${c.slot.raw}).`],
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
        // While cooldown is paused check-ins stay open all evening, so the deadline is the end of the day.
        if (isCooldownPaused(s)) return now.clone().subtract(1, 'day').format(DATE_FMT);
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
        // Before metadata is ready, today's check-ins can look empty.
        await this.metadataReady;
        await this._refundNonNegotiablePenalty(nn);

        const penaltyDate = this._nonNegotiablePenaltyDate();
        // Dates are only ever evaluated once and in order.
        if (!penaltyDate || (this.runState.nnPenaltyDate && penaltyDate <= this.runState.nnPenaltyDate)) return;

        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups, penaltyDate);
        const status = this._nonNegotiableStatus(habits);
        const allMet = status.done === status.total;

        if (allMet) {
            this.runState.nnPenaltyDate = penaltyDate;
            await this._saveAll();
            return;
        }

        let wiped = 0;
        let failed = false;
        const breakdown = {};
        for (const h of habits) {
            let changed = false;
            let snapshot = null;
            const targetPeriod = moment(penaltyDate, DATE_FMT).format('YYYY-MM');
            const ok = await safeProcessFrontMatter(this.app, h.file, fm => {
                if (fm.xpTodayDate !== penaltyDate) return;
                const amount = Number(fm.xpToday);
                if (Number.isFinite(amount) && amount > 0
                    && fm.monthlyPeriod === targetPeriod) {
                    const stat = readXp(fm, 'monthlyXp', 'monthlyLevel');
                    applyXP(stat, -amount);
                    fm.monthlyXp = roundXp(totalXp(stat.level, stat.xp));
                    delete fm.monthlyLevel;
                    wiped += amount;
                    breakdown[h.file.path] = amount;
                }
                delete fm.xpToday;
                delete fm.xpTodayDate;
                changed = true;
                snapshot = {
                    ...(this.habitBackups[h.file.path] ?? {}),
                    icon: h.icon,
                    monthlyXp: fm.monthlyXp,
                    monthlyLevel: undefined,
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
            this.runState.nnPenaltyBreakdown = breakdown;
            await this._saveAll();
        } else {
            this._refreshDashboards();
            new Notice('Habit Radar: the non-negotiable XP penalty could not be fully applied; it will retry automatically.');
            return;
        }
        this._refreshDashboards();
        if (wiped > 0) new Notice(`⚠ Non-negotiables missed — ${wiped.toFixed(1)} monthly XP removed from ${moment(penaltyDate, DATE_FMT).format('MMM D')}.`);
    }

    // If cooldown is paused and every non-negotiable is completed on the day the
    // penalty was applied, give the removed XP back.
    async _refundNonNegotiablePenalty(nn) {
        const today = hrNow().format(DATE_FMT);
        const breakdown = this.runState.nnPenaltyBreakdown;
        if (this.runState.nnPenaltyAppliedDate !== today || !breakdown || !isCooldownPaused(this.settings)) return;
        const habits = await loadHabits(this.app, this.settings.habitFolder, this.habitBackups, today);
        const status = this._nonNegotiableStatus(habits);
        if (!nn.length || status.done !== status.total) return;

        const period = moment(today, DATE_FMT).format('YYYY-MM');
        let refunded = 0;
        for (const h of habits) {
            const amount = Number(breakdown[h.file.path]);
            if (!Number.isFinite(amount) || amount <= 0) continue;
            let snapshot = null;
            const ok = await safeProcessFrontMatter(this.app, h.file, fm => {
                if (fm.monthlyPeriod !== period) return;
                const stat = readXp(fm, 'monthlyXp', 'monthlyLevel');
                applyXP(stat, amount);
                fm.monthlyXp = roundXp(totalXp(stat.level, stat.xp));
                delete fm.monthlyLevel;
                const sameDay = fm.xpTodayDate === today;
                fm.xpToday = (sameDay ? Number(fm.xpToday) || 0 : 0) + amount;
                fm.xpTodayDate = today;
                snapshot = { ...(this.habitBackups[h.file.path] ?? {}), icon: h.icon,
                    monthlyXp: fm.monthlyXp, monthlyLevel: undefined, monthlyPeriod: fm.monthlyPeriod };
            });
            if (!ok) {
                new Notice(`Habit Radar: could not restore XP to ${h.label}; will retry.`);
                return;
            }
            delete breakdown[h.file.path];
            if (snapshot) {
                refunded += amount;
                await this.saveHabitBackup(h.file.path, snapshot);
            }
        }
        this.runState.nnPenaltyAppliedDate = null;
        this.runState.nnPenaltyAmount = 0;
        this.runState.nnPenaltyBreakdown = null;
        await this._saveAll();
        this._refreshDashboards();
        if (refunded > 0) new Notice(`🎯 All non-negotiables done: ${refunded.toFixed(1)} monthly XP restored.`);
    }

    // Return stable slot keys and labels for non-negotiable and chain selectors.
    async listAllSubHabits() {
        const out = [];
        const files = this.app.vault.getMarkdownFiles()
            .filter(file => isInHabitFolder(file.path, this.settings.habitFolder));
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
        const rendered = containerEl.querySelectorAll('details.hr-settings-section');
        if (rendered.length) this.openSections = new Set([...rendered].filter(d => d.open).map(d => d.dataset.key));
        containerEl.empty();
        containerEl.addClass('hr-settings');
        this.plugin._applyBreakTint(containerEl);
        this.cooldownTimeInputs = [];
        const st = this.plugin.settings;

        const habits = this.section('habits', 'Habits', 'Habit folder, cooldown and slump mode');
        new Setting(habits)
            .setName('Habit folder')
            .setDesc('Folder containing your habit Markdown files.')
            .addText(text => {
                text.setPlaceholder('habits').setValue(this.plugin.settings.habitFolder);
                // Apply on blur: a half-typed path could match, and reformat, unrelated notes.
                text.inputEl.addEventListener('blur', async () => {
                    const folder = text.getValue().trim().replace(/^\/+|\/+$/g, '');
                    if (folder === this.plugin.settings.habitFolder) return;
                    if (!folder) {
                        text.setValue(this.plugin.settings.habitFolder);
                        new Notice('Habit Radar: the habit folder cannot be empty.');
                        return;
                    }
                    this.plugin.settings.habitFolder = folder;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                    this.plugin._refreshProgressViews();
                });
            });

        new Setting(habits)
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

        new Setting(habits)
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

        new Setting(habits)
            .setName('Pause cooldown during slumps')
            .setDesc('If no day in the past week had every scheduled habit completed, keep check-ins open in the evening until you complete a full day again.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.pauseCooldownInSlump !== false)
                .onChange(async value => {
                    this.plugin.settings.pauseCooldownInSlump = value;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                }));

        const subHabits = this.section('subHabits', 'Sub-habits', 'Non-negotiables and the sub-habit editor');
        new Setting(subHabits)
            .setName('Edit sub-habits')
            .setDesc('Add, remove, reorder and schedule sub-habits across all habits.')
            .addButton(button => button
                .setButtonText('Open editor')
                .onClick(() => this.plugin._editSubHabits()));
        new Setting(subHabits)
            .setName('Non-negotiable sub-habits')
            .setDesc('Select up to three sub-habits. If any scheduled selection is incomplete one hour after cooldown starts (end of day while cooldown is paused), all monthly XP earned that day is removed.');
        const nonNegotiableList = subHabits.createEl('div', { cls: 'habit-nn-list' });
        this.renderNonNegotiables(nonNegotiableList).catch(err => {
            console.error('[HabitRadar] unable to load non-negotiable settings:', err);
            new Notice('Habit Radar: could not load non-negotiable sub-habits.');
        });

        const scheduledBreak = breakRangeFor(hrNow().format(DATE_FMT));
        const breakHint = scheduledBreak ? `On until ${scheduledBreak.end}` : isTermBreakOn() ? 'On' : 'Off';
        const termBreak = this.section('termBreak', 'Term break', breakHint);
        termBreak.createEl('p', { cls: 'setting-item-description hr-settings-note',
            text: 'In term break mode, the dashboard shows sub-habits marked "Term break only" or "Term and break" (set under Active in, in the sub-habit editor). Habits with no break sub-habits are hidden and don\'t affect streaks.' });
        new Setting(termBreak)
            .setName('Term break mode')
            .setDesc(scheduledBreak ? `On by schedule until ${scheduledBreak.end}.` : 'Switch to break sub-habits now. Also available as the Toggle term break mode command.')
            .addToggle(toggle => toggle
                .setValue(isTermBreakOn())
                .onChange(value => this.plugin._setTermBreak(value).catch(error => {
                    console.error('[HabitRadar] unable to toggle term break mode:', error);
                    new Notice('Habit Radar: could not update term break mode.');
                }).finally(() => this.display())));

        const breakDates = new Setting(termBreak)
            .setName('Break dates')
            .setDesc('One break per line, e.g. 2026-12-19 to 2027-01-05. Term break mode turns on automatically on these dates.');
        breakDates.addTextArea(area => {
            area.setPlaceholder('2026-12-19 to 2027-01-05').setValue(st.termBreakRanges);
            area.inputEl.addEventListener('blur', async () => {
                    const value = area.getValue();
                    const { invalid } = parseBreakRanges(value);
                    area.inputEl.toggleClass('hr-input-invalid', invalid.length > 0);
                    breakDates.setDesc(invalid.length
                        ? `Not understood: ${invalid.join('; ')}. Use YYYY-MM-DD to YYYY-MM-DD.`
                        : 'One break per line, e.g. 2026-12-19 to 2027-01-05. Term break mode turns on automatically on these dates.');
                    if (invalid.length) return;
                    st.termBreakRanges = value;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                    this.plugin._refreshProgressViews();
                    this.plugin._applyBreakTint(this.containerEl);
            });
            area.inputEl.rows = 3;
        });

        new Setting(termBreak)
            .setName('Break background colour')
            .setDesc('Tints the dashboard, statistics page and these settings while term break mode is on.')
            .addColorPicker(picker => picker
                .setValue(st.termBreakColor)
                .onChange(async value => {
                    st.termBreakColor = value;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                    this.plugin._refreshProgressViews();
                    this.plugin._applyBreakTint(this.containerEl);
                }))
            .addExtraButton(button => button
                .setIcon('rotate-ccw')
                .setTooltip('Reset colour')
                .onClick(async () => {
                    st.termBreakColor = DEFAULT_SETTINGS.termBreakColor;
                    await this.plugin.saveSettings();
                    this.plugin._refreshDashboards();
                    this.plugin._refreshProgressViews();
                    this.display();
                }));

        const reminders = this.section('reminders', 'Reminders', 'Sub-habit reminders, at-risk warnings and startup');
        new Setting(reminders)
            .setName('Sub-habit reminders')
            .setDesc('Show a notice with a check-in button when a timed sub-habit\'s window opens. Each sub-habit is reminded once per day.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.remindersEnabled)
                .onChange(async value => {
                    this.plugin.settings.remindersEnabled = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(reminders)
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
            new Setting(reminders)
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

        new Setting(reminders)
            .setName('Open dashboard on startup')
            .setDesc('Reveal the habit dashboard when the vault opens. Clicking the status bar count also opens it.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.openDashboardOnStartup)
                .onChange(async value => {
                    this.plugin.settings.openDashboardOnStartup = value;
                    await this.plugin.saveSettings();
                }));

        const review = this.section('review', 'Reflection and review', 'Reflections and weekly reviews');
        const textSetting = (name, desc, key, placeholder) => new Setting(review)
            .setName(name)
            .setDesc(desc)
            .addText(text => text
                .setPlaceholder(placeholder)
                .setValue(String(st[key] ?? ''))
                .onChange(async value => {
                    st[key] = value.trim();
                    await this.plugin.saveSettings();
                }));
        textSetting('Reflection folder', 'Where "Reflect on habit…" creates notes. They count toward the Scribe and Loremaster achievements.',
            'reflectionFolder', 'Reflections');
        textSetting('Weekly review folder', 'Where "Create weekly review" saves notes, named like 2026-W52.', 'reviewFolder', 'Reviews');
        new Setting(review)
            .setName('Weekly review reminder')
            .setDesc('On Sunday from 18:00, show a notice with a button that creates the review.')
            .addToggle(toggle => toggle
                .setValue(st.weeklyReviewReminder !== false)
                .onChange(async value => {
                    st.weeklyReviewReminder = value;
                    await this.plugin.saveSettings();
                }));

        if (this.plugin._oneLine()) {
            const oneLine = this.section('oneline', 'One Line a Day', st.requireMorningLine !== false ? 'Morning line required' : 'Linked');
            new Setting(oneLine)
                .setName('Morning line before check-ins')
                .setDesc('Check-ins stay locked each day until this morning\'s line is written in One Line a Day.')
                .addToggle(toggle => toggle
                    .setValue(st.requireMorningLine !== false)
                    .onChange(async value => {
                        st.requireMorningLine = value;
                        await this.plugin.saveSettings();
                        this.plugin._refreshDashboards();
                    }));
            new Setting(oneLine)
                .setName('Include in weekly reviews')
                .setDesc('Add the week\'s morning and evening lines and highlights to the weekly review.')
                .addToggle(toggle => toggle
                    .setValue(st.includeJournalInReview !== false)
                    .onChange(async value => {
                        st.includeJournalInReview = value;
                        await this.plugin.saveSettings();
                    }));
        }

        const water = this.section('water', 'Water', st.waterEnabled ? 'On' : 'Off');
        new Setting(water)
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
        if (st.waterEnabled) {
            new Setting(water)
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

            this.addNumberSetting(water, 'Water per command (ml)', 'Amount added by the Add water command and dashboard button.', 'waterIncrement', 1);
            this.addNumberSetting(water, 'Water scale (ml)', 'Water amount that provides a 1× XP multiplier increase.', 'waterScale', 1);
            this.addNumberSetting(water, 'Maximum water multiplier', 'Maximum XP multiplier from water.', 'waterCapMult', 1);
        }

        const revision = this.section('revision', 'Revision', st.revisionEnabled ? 'On' : 'Off');
        new Setting(revision)
            .setName('Enable revision score bonus')
            .setDesc('Each correct mark in today\'s daily note adds 1% to the XP of every check-in that day.')
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.revisionEnabled)
                .onChange(async value => {
                    this.plugin.settings.revisionEnabled = value;
                    await this.plugin.saveSettings();
                    this.display();
                    this.plugin._refreshDashboards();
                }));
        if (st.revisionEnabled) {
            new Setting(revision)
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

            new Setting(revision)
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

            new Setting(revision)
                .setName('Revision error log path')
                .setDesc('Where mistakes are logged. Use {subjectName} for one log per subject folder; the score form lists those folders as subjects and the notes in each subject’s notes folder as topics.')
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
        }

        if (st.waterEnabled || st.revisionEnabled) {
            const daily = this.section('daily', 'Daily notes', 'Where water and revision values are read from');
            new Setting(daily)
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

            new Setting(daily)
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
        }

        const automation = this.section('automation', 'Automation', !Platform.isDesktopApp ? 'Desktop only' : st.pythonScriptPath ? 'Daily script on' : 'Daily script off');
        new Setting(automation)
            .setName('Daily Python script')
            .setDesc('Optional .py file to run once per day when the vault is open. Use a vault-relative or absolute path; desktop only.')
            .addText(text => text
                .setPlaceholder('scripts/daily.py')
                .setValue(this.plugin.settings.pythonScriptPath)
                .onChange(async value => {
                    this.plugin.settings.pythonScriptPath = value.trim();
                    await this.plugin.saveSettings();
                }));

        new Setting(automation)
            .setName('Python executable')
            .setDesc('Executable name or path used to run the daily script.')
            .addText(text => text
                .setPlaceholder('python3')
                .setValue(this.plugin.settings.pythonExecutable)
                .onChange(async value => {
                    this.plugin.settings.pythonExecutable = value.trim() || 'python3';
                    await this.plugin.saveSettings();
                }));

        new Setting(automation)
            .setName('Test daily script')
            .setDesc('Run the configured script immediately without changing its automatic daily run.')
            .addButton(button => button
                .setButtonText('Run now')
                .setDisabled(!Platform.isDesktopApp)
                .onClick(() => this.plugin._runDailyPython(true).catch(error => {
                    console.error('[HabitRadar] manual Python script run failed:', error);
                    new Notice('Habit Radar: could not run the Python script. See the developer console.');
                })));
    }

    // A foldable group; open/closed state survives re-renders of the tab.
    section(key, title, hint) {
        this.openSections ??= new Set(['habits']);
        const details = this.containerEl.createEl('details', { cls: 'hr-settings-section' });
        details.dataset.key = key;
        details.open = this.openSections.has(key);
        const summary = details.createEl('summary', { cls: 'hr-settings-summary' });
        summary.createEl('span', { cls: 'hr-settings-title', text: title });
        if (hint) summary.createEl('span', { cls: 'hr-settings-hint', text: hint });
        details.addEventListener('toggle', () => {
            if (details.open) this.openSections.add(key);
            else this.openSections.delete(key);
        });
        return details.createEl('div', { cls: 'hr-settings-body' });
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
const LEGACY_GRAPH_VIEW = 'habit-radar-achievements-graph';
const COL = { common:'#8b93a3', rare:'#2bb3c6', epic:'#8a5cff', legend:'#e0a92a' };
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
    { id:'first-light', label:'First Light', desc:'Your first check-in', rarity:'common', requires:[], check:s=>s.totalChecks>=1||s.hasHistoricalCompletion===true },
    { id:'kindling', label:'Kindling', desc:'7-day streak on any habit', rarity:'common', requires:['first-light'], check:s=>s.maxStreak>=7 },
    { id:'on-fire', label:'On Fire', desc:'30-day streak on any habit', rarity:'rare', requires:['kindling'], check:s=>s.maxStreak>=30 },
    { id:'relentless', label:'Relentless', desc:'100-day streak on any habit', rarity:'epic', requires:['on-fire'], check:s=>s.maxStreak>=100 },
    { id:'unbreakable', label:'Unbreakable', desc:'365-day streak on any habit', rarity:'legend', requires:['relentless'], check:s=>s.maxStreak>=365 },
    { id:'perfect-storm', label:'Perfect Storm', desc:'Every habit at a 30-day streak at once', rarity:'legend', requires:['on-fire'], check:s=>s.habits&&s.habits.length>0&&s.habits.every(h=>h.streak>=30) },
    { id:'apprentice', label:'Apprentice', desc:'Reach level 10', rarity:'common', requires:['first-light'], check:s=>s.level>=10 },
    { id:'seasoned', label:'Seasoned', desc:'Reach level 25', rarity:'rare', requires:['apprentice'], check:s=>s.level>=25 },
    { id:'veteran', label:'Veteran', desc:'Reach level 50', rarity:'epic', requires:['seasoned'], check:s=>s.level>=50 },
    { id:'ascendant', label:'Ascendant', desc:'Reach level 100', rarity:'legend', requires:['veteran'], check:s=>s.level>=100 },
    { id:'dabbler', label:'Dabbler', desc:'Track 5 habits', rarity:'common', requires:['first-light'], check:s=>s.habits&&s.habits.length>=5 },
    { id:'well-rounded', label:'Well-Rounded', desc:'8 habits, each on a 7-day streak', rarity:'rare', requires:['dabbler'], check:s=>s.habits&&s.habits.length>=8&&s.habits.every(h=>h.streak>=7) },
    { id:'full-house', label:'Full House', desc:'Every habit completed daily, 30 days running', rarity:'epic', requires:['well-rounded'], check:s=>s.fullHouseStreak>=30 },
    { id:'grand-slam', label:'Grand Slam', desc:'A perfect calendar month, no gaps', rarity:'legend', requires:['full-house'], check:s=>s.perfectMonth===true },
    { id:'line-sand', label:'Line in the Sand', desc:'Set your first non-negotiable', rarity:'common', requires:['first-light'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>=1 },
    { id:'iron-month', label:'Iron Month', desc:'All non-negotiables held 30 days', rarity:'rare', requires:['line-sand'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>0&&s.nonNegotiables.every(n=>n.streak>=30) },
    { id:'immovable', label:'Immovable', desc:'180-day non-negotiable streak', rarity:'epic', requires:['iron-month'], check:s=>s.maxNonNegStreak>=180 },
    { id:'sworn', label:'Sworn', desc:'365 days, no non-negotiable missed', rarity:'legend', requires:['immovable'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>0&&s.nonNegotiables.every(n=>n.streak>=365) },
    { id:'scribe', label:'Scribe', desc:'Attach your first reflection note to a habit', rarity:'common', requires:['first-light'], check:(s,v)=>v.reflectionNotes>=1 },
    { id:'chronicler', label:'Chronicler', desc:'30-day daily-note streak', rarity:'rare', requires:['scribe'], check:(s,v)=>v.dailyNoteStreak>=30 },
    { id:'cartographer', label:'Cartographer', desc:'100 internal links across the vault', rarity:'rare', requires:['first-light'], check:(s,v)=>v.links>=100 },
    { id:'loremaster', label:'Loremaster', desc:'50 habit-reflection notes written', rarity:'epic', requires:['cartographer'], check:(s,v)=>v.reflectionNotes>=50 },
    { id:'magnum-opus', label:'Magnum Opus', desc:'250,000 words across the vault', rarity:'legend', requires:['loremaster'], check:(s,v)=>v.words>=250000 },
    { id:'hydrated', label:'Hydrated', desc:'Water-intake bonus hit 30 days', rarity:'rare', requires:['first-light'], hidden:true, check:s=>s.waterBonusDays>=30 },
    { id:'phoenix', label:'Phoenix', desc:'Restore a broken streak within the grace window', rarity:'rare', requires:['first-light'], hidden:true, check:s=>s.streakRestored===true },
    { id:'total-recall', label:'Total Recall', desc:'Clear a spaced-repetition review backlog', rarity:'rare', requires:['first-light'], hidden:true, check:s=>s.srBacklogCleared===true },
    { id:'completionist', label:'Completionist', desc:'Unlock every other achievement', rarity:'legend', requires:['unbreakable','ascendant','grand-slam','sworn','magnum-opus'], hidden:true, check:null }
];
// Current value and target for each achievement, for the progress bars.
const nnMin = s => s.nonNegotiables?.length ? Math.min(...s.nonNegotiables.map(n => n.streak)) : 0;
const habitMin = s => s.habits?.length ? Math.min(...s.habits.map(h => h.streak)) : 0;
const GOALS = {
    'first-light': s => [s.totalChecks >= 1 || s.hasHistoricalCompletion ? 1 : 0, 1],
    'kindling': s => [s.maxStreak, 7],
    'on-fire': s => [s.maxStreak, 30],
    'relentless': s => [s.maxStreak, 100],
    'unbreakable': s => [s.maxStreak, 365],
    'perfect-storm': s => [habitMin(s), 30],
    'apprentice': s => [s.level, 10],
    'seasoned': s => [s.level, 25],
    'veteran': s => [s.level, 50],
    'ascendant': s => [s.level, 100],
    'dabbler': s => [s.habits?.length || 0, 5],
    'well-rounded': s => [(s.habits || []).filter(h => h.streak >= 7).length, Math.max(8, s.habits?.length || 0)],
    'full-house': s => [s.fullHouseStreak, 30],
    'grand-slam': s => [s.perfectMonth ? 1 : 0, 1],
    'line-sand': s => [s.nonNegotiables?.length || 0, 1],
    'iron-month': s => [nnMin(s), 30],
    'immovable': s => [s.maxNonNegStreak, 180],
    'sworn': s => [nnMin(s), 365],
    'scribe': (s, v) => [v.reflectionNotes, 1],
    'chronicler': (s, v) => [v.dailyNoteStreak, 30],
    'cartographer': (s, v) => [v.links, 100],
    'loremaster': (s, v) => [v.reflectionNotes, 50],
    'magnum-opus': (s, v) => [v.words, 250000],
    'hydrated': s => [s.waterBonusDays, 30],
    'phoenix': s => [s.streakRestored ? 1 : 0, 1],
    'total-recall': s => [s.srBacklogCleared ? 1 : 0, 1],
};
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
`;

// ---- audio (original bell fanfare) ----
function impulse(ac,dur,decay){const n=ac.sampleRate*dur,b=ac.createBuffer(2,n,ac.sampleRate);for(let ch=0;ch<2;ch++){const d=b.getChannelData(ch);for(let i=0;i<n;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/n,decay);}return b;}
function bell(ac,freq,t0,dur,peak){const o=ac.createOscillator(),m=ac.createOscillator(),mg=ac.createGain(),g=ac.createGain();o.type='sine';o.frequency.value=freq;m.type='sine';m.frequency.value=freq*2.01;mg.gain.value=freq*1.5;m.connect(mg).connect(o.frequency);g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(peak,t0+.006);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);o.connect(g).connect(ac.master);o.start(t0);m.start(t0);o.stop(t0+dur+.02);m.stop(t0+dur+.02);}
function tone(ac,freq,t0,dur,peak,type){const o=ac.createOscillator(),g=ac.createGain();o.type=type||'triangle';o.frequency.value=freq;g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(peak,t0+.02);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);o.connect(g).connect(ac.master);o.start(t0);o.stop(t0+dur+.02);}
function noise(ac,t0,dur,peak,hp){const src=ac.createBufferSource(),b=ac.createBuffer(1,ac.sampleRate*dur,ac.sampleRate),d=b.getChannelData(0);for(let i=0;i<d.length;i++)d[i]=(Math.random()*2-1)*(1-i/d.length);src.buffer=b;const f=ac.createBiquadFilter();f.type='highpass';f.frequency.value=hp||4000;const g=ac.createGain();g.gain.setValueAtTime(peak,t0);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);src.connect(f).connect(g).connect(ac.master);src.start(t0);src.stop(t0+dur);}
const NOTE = {C2:65.41,C3:130.81,C4:261.63,E4:329.63,G4:392,C5:523.25,G5:783.99,C6:1046.5,E6:1318.51,G6:1567.98,C7:2093};

class Achievements {
    constructor(plugin){ this.plugin=plugin; this.app=plugin.app; this.unlocked={}; this.queue=[]; this.busy=false; }

    async load(){
        await this.readStore();
        this.styleEl=document.head.createEl('style',{text:CSS});
        this.fx=document.body.createDiv('hra-fx');
        this.wrap=document.body.createDiv('hra-wrap');
        this.app.workspace.onLayoutReady(()=>this.app.workspace.detachLeavesOfType(LEGACY_GRAPH_VIEW));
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
    refreshViews(){ this.plugin._refreshProgressViews?.(); }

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
            this.refreshViews();
        }
    }

    enqueue(a){ this.queue.push(a); if(!this.busy) this.next(); }
    next(){ const a=this.queue.shift(); if(!a){this.busy=false;return;} this.busy=true; this.toast(a); setTimeout(()=>this.next(),900); }

    notify(title, description, undo = null, xpBar = null) {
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
        if (xpBar) {
            el.classList.add('has-xp-bar');
            text.appendChild(this._xpBar(xpBar));
        }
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
        window.setTimeout(dismiss, undo || xpBar ? 6000 : 4200);
    }

    // Level badge, progress bar with previous XP in white and the new XP in green,
    // "+X XP" over the green part and a running total underneath.
    _xpBar({ level, needed, from, to, earned, leveledUp }) {
        const pct = value => `${Math.max(0, Math.min(100, value / needed * 100)).toFixed(1)}%`;
        const wrap = document.createElement('div');
        wrap.className = 'hra-xp';
        const badge = (cls, text) => {
            const el = document.createElement('span');
            el.className = `hra-xp-level ${cls}`;
            el.textContent = text;
            return el;
        };
        const track = document.createElement('div');
        track.className = 'hra-xp-track';
        const base = document.createElement('div');
        base.className = 'hra-xp-base';
        base.style.width = pct(from);
        const gain = document.createElement('div');
        gain.className = 'hra-xp-gain';
        gain.style.left = pct(from);
        gain.style.width = '0%';
        const label = document.createElement('span');
        label.className = 'hra-xp-earned';
        label.textContent = `+${earned.toFixed(1)} XP${leveledUp ? ' · Level up!' : ''}`;
        label.style.left = `${Math.max(18, Math.min(82, (from + (to - from) / 2) / needed * 100)).toFixed(1)}%`;
        track.append(base, gain, label);
        const total = document.createElement('span');
        total.className = 'hra-xp-total';
        total.textContent = `${from.toFixed(1)}/${needed}`;
        wrap.append(badge('is-current', String(level)), track, badge('is-next', String(level + 1)), total);

        // Grow the green segment and count the total up once the toast has landed.
        window.setTimeout(() => {
            gain.style.width = pct(to - from);
            const start = performance.now();
            const step = now => {
                const t = Math.min(1, (now - start) / 700);
                total.textContent = `${(from + (to - from) * t).toFixed(1)}/${needed}`;
                if (t < 1 && wrap.isConnected) requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        }, 650);
        return wrap;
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