# Habit Radar

Habit Radar is an Obsidian plugin for tracking daily habits through a dashboard, sub-habit check-ins, streaks, and XP. Habit data is stored in Markdown frontmatter in your vault.

## Features

- Daily dashboard in the left sidebar with cooldown-aware check-ins; while cooldown is active, habit cards are hidden, cooldown settings are locked, and daily completion rings compare today with yesterday and a week ago.
- Separate full-width Statistics and Achievement Progress page, opened with a command, with a level emblem and career totals (tap **XP by habit** for each habit's share), a level for each **I am…** category, a habit-completion radar (with each habit's best streak and total reps), and an achievement shelf.
- Popup notifications for unlocked achievements and saved check-ins.
- A daily focus habit: the scheduled habit with the lowest completion rate this month earns 1.5× XP on its check-ins today.
- Synced achievement progress for verified water-bonus days, non-negotiable streaks, vault activity, and habit reflections.
- Sub-habits, including cross-habit chain prerequisites, selectable days of the week, and actions that open a URL, note, or Obsidian command.
- Sub-habit settings autosave as you edit, with one save status for the editor.
- Today's completed/scheduled habit count in Obsidian's status bar; click it to open the dashboard.
- Reminders when a timed sub-habit's window opens, with a one-click check-in button.
- An at-risk warning before cooldown starts, listing unfinished non-negotiables (with the XP at stake) and streaks that would break.
- A **Check in habit…** command for checking in any available sub-habit from the command palette or a hotkey.
- Per-habit and overall streaks and completion history.
- Monthly XP and levels, with lifetime XP tracked separately. Each habit starts a new month with 10% of the monthly XP it earned the month before.
- On the first two days of a month, a recap of the previous month at the bottom of the dashboard: level reached, monthly XP, completion rate, perfect days and best habit.
- XP bonuses for streaks, water, chain progress, and daily habit-completion combos. Random rewards can also add XP.
- Optional revision score tracking, with an XP bonus based on marks scored versus marks completed and integrated mistake logging.
- Up to three non-negotiable sub-habits; missing a scheduled selection one hour after cooldown starts removes all monthly XP earned that day.
- Water tracking stored in the frontmatter of the day's note.
- Daily water and non-negotiable progress cards, plus sub-habit markers and weekly streak indicators.
- The dashboard lists every habit with all of today's sub-habits underneath, each with its own check-in button (with its time, if it has one). The pill on the habit row checks in the next sub-habit. Finished habits shrink to their header row and move to a **Done** group below all incomplete habits. A habit whose sub-habits are all untimed (`any` or `chain`) and that chains after a sub-habit in another unfinished habit is shown, indented, directly below that habit.
- Every check-in notification has an **Undo** button for a few seconds and an XP bar showing the habit's monthly level, the XP it already had, and the XP just gained.
- Term break mode: a separate set of sub-habits for school or university breaks, switched on manually or by scheduled dates, with a tinted background so it's obvious which set is active.
- Evening cooldown pauses automatically during a slump (no fully completed day in the past week) and returns once a full day is completed.
- A protocol URL for checking in from external shortcuts or widgets.
- Tools based on *Atomic Habits*: never miss twice (one forgiven missed day), a 2-minute version of each sub-habit, identity votes, cues (implementation intentions), reflection notes and a weekly review. See [Atomic Habits tools](#atomic-habits-tools).

## Installation

For a manual installation, copy `main.js`, `styles.css`, and `manifest.json` into the plugin folder. Achievement support is bundled into `main.js`, so no separate JavaScript file is required.

```text
<your-vault>/.obsidian/plugins/habit-radar/
```

Restart or reload Obsidian, then enable **Habit Radar** under **Settings → Community plugins**.

## Setup

1. Create a folder of habit Markdown notes, or choose an existing one.
2. Set that folder in **Settings → Habit Radar → Habits → Habit folder**.
3. Open **Open Habit Dashboard** from the command palette or the ribbon icon. The dashboard opens in the left sidebar and shows non-negotiable progress and today's scheduled habits. Run **Open Statistics and Achievement Progress** from the command palette to view habit performance, monthly levels, and achievement progress.
4. Optionally configure water tracking, cooldown times, and non-negotiable sub-habits in plugin settings. Habit Radar uses the device's local timezone. Toggle Flex Mode from the **Toggle Flex Mode** command.

Settings are grouped into foldable sections: Habits, Sub-habits, Term break, Reminders, Reflection and review, One Line a Day (shown only when that plugin is enabled), Water, Revision, Daily notes (shown when water or revision is on), and Automation. Water and revision show their options only when enabled. Use the **Edit sub-habits (all habits)** command, **Open editor** under **Sub-habits**, or right-click (long-press on touch screens) a habit on the dashboard and choose **Edit sub-habits**. Changes autosave, and one status line at the bottom reports save state.

The editor shows each habit as a column; on a phone, swipe sideways between them. The top of each column holds the habit's icon, name and category (**I am** Health, Karma or Skill). Each sub-habit is one line summarising its schedule, such as `07:30 · Weekdays · "after coffee" · 2′`. Tap it to edit:

- **When:** **Any time**, **At** a time, **Between** two times, or **After…** another sub-habit (the previous one in the same habit, or one in another habit). Pick days with the day buttons or the **Every day**, **Weekdays** and **Weekends** presets.
- **Make it easier:** the cue and the 2-minute version.
- **On tap:** open a website or note, or run a command, when the sub-habit's name is tapped on the dashboard.
- **Advanced:** term or break only, and whether it's one of your (up to three) non-negotiables.

Reorder sub-habits by dragging the ⠿ handle; on iOS, use the ↑ and ↓ buttons.

On desktop, **Daily Python script** can be set to a vault-relative or absolute `.py` path. The configured file runs once per day when the vault is open; **Run now** tests it immediately. Set **Python executable** if your interpreter is not available as `python3`.

To use pandas in a daily script to read CSV files, install it into the same Python environment used by **Python executable**:

```sh
python3 -m pip install pandas
```

For a different interpreter, replace `python3` with its executable path. The script runs with the vault as its working directory, so CSV paths can be vault-relative:

```python
import pandas as pd

data = pd.read_csv("data/example.csv")
```

The shortest habit frontmatter can be as simple as:

```yaml
---
subHabits: [Read @07:30, Journal]
---
```

Times after `@` are optional; without one, the sub-habit is available any time. When a habit note is loaded, Habit Radar rewrites its sub-habits as one line each:

```yaml
subHabits:
  - Read | 07:30 | weekdays | term | cue: after coffee | 2min: 1 page | #re
  - Long walk | chain | weekends | after: habits/Gym.md::st | #lw
```

The name comes first, then only the parts that differ from the defaults: the time (`07:30`, `07:00-08:00` or `chain`; omitted for any time), the days (`weekdays`, `weekends` or names such as `Mon, Wed`; omitted for every day), `term` or `break`, and `cue:`, `2min:`, `tap:` (the action) and `after:` (a sub-habit in another habit). The `#…` at the end is the sub-habit's stable ID, made from the name's initials (with a number added if two would clash). Long IDs from older versions are shortened once, together with every reference to them. A `|` inside a value is written as `\|`. The sub-habit editor writes this format for you.

Older formats are still read and converted when the note loads: the short strings above, structured entries (`name:`, `time:`, `days:` …), and the `plannedTime`/`subAction` parallel arrays. IDs, today's progress, actions and chain prerequisites are kept.

Habit Radar also keeps habit frontmatter compact: default-valued properties (such as an all-days `target`), empty monthly history, expired daily slot markers, and daily XP older than yesterday are omitted. `title` is only written when it differs from the file name. XP is stored as a total (`xp` for lifetime, `monthlyXp` for the current month), and levels are worked out from it; notes with the older `level`/`monthlyLevel` fields are converted when they load. Monthly history is stored as one line per month, such as `2026-11 37.3xp`. Defaults are supplied when the note is read, so the dashboard and tracking behavior are unchanged. Non-default progress, history, and stable sub-habit IDs remain in the note.

## Commands

- **Open Habit Dashboard** — open today's habit dashboard.
- **Open Statistics and Achievement Progress** — open the separate statistics and achievement progress page.
- **Check in habit…** — pick any sub-habit that can be checked in right now and check it in without opening the dashboard. Assign it a hotkey for one-keystroke check-ins.
- **Toggle term break mode** — switch between term and break sub-habits.
- **Toggle Flex Mode** — enable or disable Flex Mode, which allows timed habits outside their normal time window.
- **Edit sub-habits (all habits)** — add, remove, reorder, or configure sub-habits across habit notes.
- **Add water** — add the configured water amount to today's daily note.
- **Add revision score** — record a score and, for missed marks, log topics and corrections.
- **Re-check achievements now** — re-evaluate achievement progress.
- **Reflect on habit…** — pick a habit and create a reflection note for it.
- **Create weekly review** — create (or open) this week's review note.

## Term break mode

Each sub-habit can be active in term, in term breaks, or in both (the default). Set this under **Schedule, actions and chain → Active in** in the sub-habit editor, or with `mode: term` / `mode: break` in the note's `subHabits` entries.

While term break mode is on:

- The dashboard, quick check-in and reminders only show sub-habits that are active in breaks.
- A habit with no break sub-habits is hidden. It isn't scheduled, so it doesn't break streaks or count towards slump detection, completion rings or statistics. Streaks carry over the break: completing a habit on its first scheduled day after the break continues its streak.
- The dashboard, Statistics page and Habit Radar settings are tinted with **Break background colour**, and the dashboard shows a "Term break" banner.

Turn it on with the **Toggle term break mode** command or the **Term break mode** switch in the **Term break** settings section. To have it turn on automatically, list break dates there, one per line (`2026-12-19 to 2027-01-05`, or a single `YYYY-MM-DD` date). Scheduled breaks can't be switched off early with the toggle; edit the dates instead. Days on which break mode was switched on manually are remembered, so past streaks and statistics stay correct after it's turned off.

## Slump mode

If none of today and the previous seven days had every scheduled habit completed, Habit Radar pauses the evening cooldown: habit cards stay visible and check-ins stay open after the cooldown start time. Completing every scheduled habit in a single day brings cooldown back. A notice appears when the pause starts and ends, and the dashboard shows a banner during cooldown hours. Days before a habit note was created are not counted, so a new setup is not treated as a slump. The non-negotiable XP penalty still applies, but its deadline moves to the end of the day, and if a penalty was already applied that day, completing every non-negotiable before midnight restores the XP. Turn this off with **Pause cooldown during slumps** in the **Habits** settings section.

## Reminders

Under **Settings → Habit Radar → Reminders**:

- **Sub-habit reminders** (on by default) shows a notice when a timed sub-habit's window opens, with **Check in** and **Open dashboard** buttons. Each sub-habit is reminded at most once per day, including across restarts; when more than two are due at once, they are grouped into one notice.
- **At-risk warnings** (on by default) shows one notice per day, **Warning lead time** minutes (30 by default) before cooldown starts, if any scheduled non-negotiables are unfinished or any active streak has not been completed today. Warnings only apply to evening cooldowns, where the warning time falls after noon.
- **Open dashboard on startup** (off by default) reveals the dashboard when the vault opens.

## Water tracking

Turn on **Enable water bonus** in the **Water** settings section. Set the daily note folder and filename format under **Daily notes** to match your vault, and choose the frontmatter property that stores water. Water values are in millilitres. The **Water per command (ml)** setting controls the amount added by **Add water** (250 ml by default).

XP water bonuses scale with the logged amount relative to **Water scale**, and are capped by **Max multiplier**. The dashboard displays today's logged water and provides a button to add the configured amount.

## Revision score tracking

Turn on **Enable revision score bonus** in the **Revision** settings section to show a revision tracker on the dashboard, laid out like the water tracker (marks scored/completed, XP bonus, progress bar and a **+marks** button). Use **Add revision score** or the dashboard button to enter the marks scored and total marks for a revision session. Results are added to today's totals, and scored marks cannot exceed completed marks. Each correct mark adds 1% to the XP of every check-in that day, on top of the other bonuses, with no cap: 34 correct marks gives +34%, and 120 gives +120%.

When a score is incomplete, the form asks for one subject for the whole session, then a row per mistake: a topic, a mistake type (knowledge, wrong term, method, misread or timing) and the correction. Add rows with **+ Add mistake**. Subjects are the folders that **Revision error log path** points to, and topics are a drop-down of the Markdown notes in that subject's `notes` folder; the last subject used is preselected. The log path is set only in the **Revision** settings section and defaults to `subjects/{subjectName}/error log.md`, so each subject has its own log. The plugin checks the log's table format before changing the score, appends rows against the latest file contents, and saves the score last. If a log update partially succeeds, retrying skips rows already present.

## Achievement progress

Achievement unlocks and evidence are stored in Habit Radar's plugin data so Obsidian Sync can carry them across devices. Exact verified check-in counts and water-bonus dates begin tracking after this version is installed. The old `totalChecks` property, which could be inferred from completed days, is no longer stored; a historical completed habit can still prove the First Light achievement without guessing its number of check-ins. Per-sub-habit history before tracking began cannot be reconstructed.

Habit reflection notes count when their frontmatter explicitly identifies them and links to a habit:

```yaml
---
habitReflection: true
habit: "[[habits/Read]]"
---
```

The Statistics and Achievement Progress page shows achievements as a scrollable shelf below the completion radar: unlocked ones first in their rarity colour with a ✓ badge, locked ones greyed out and filling up from the bottom, with a % progress badge. Tap one for its description and exact progress. Hidden achievements appear once they have progress; vault word totals count note bodies, excluding YAML frontmatter. Phoenix requires a real streak-restoration feature, and Total Recall requires an integration with a spaced-repetition plugin. Adapter plugins may report confirmed events through Obsidian workspace events: trigger `habit-radar:streak-restored` with a stable event ID only after restoring a streak; trigger `habit-radar:srs-backlog-cleared` with `(previousCount, remainingCount, eventId)` when a nonempty review backlog reaches zero. Habit Radar validates the SRS transition, deduplicates each achievement signal, persists it, and reevaluates achievements. These hooks do not implement streak restoration or an SRS adapter themselves.

## Statistics page

The page uses the full width of its tab: two columns on a wide screen, one on a phone. It opens with a level emblem whose ring fills towards the next level, the XP to the next level, this month's level and tiles for total reps, check-ins, best streak, the top current streak and the number of habits. Tap **XP by habit** to list how much lifetime XP each habit has contributed. Below it, **I am…** shows a level for Health, Karma and Skill, worked out from the total lifetime XP of the habits in each, with this month's votes.

When the page opens, panels slide in one after another, numbers count up, bars and the level ring fill, the completion radar grows from the centre and achievements pop in. Refreshes after a check-in don't replay the animation, and none of it plays when the system's reduced-motion setting is on.

**Habit completion** is a radar chart with one axis per habit, showing this month's completion rate as a percentage (days before a habit's note existed aren't counted, and today counts once it's done). The two previous months are drawn behind it as fainter dashed shapes, so you can see which habits are improving. Tap a habit's name to show a heatmap of its last 3 weeks in the panel to the right of the radar (one column per week, Monday to Sunday): filled squares are completed days, red-tinted squares are missed scheduled days, faded squares are days it wasn't scheduled, and today is outlined. Tap the name again to clear it. The heatmap shows whether a day was fully completed; the number of sub-habits done isn't stored for past days. The radar needs at least three habits.

## Focus habit

Each day, the scheduled habit with the lowest completion rate so far this month (up to yesterday; on the 1st, last month) becomes the focus habit. Its check-ins earn 1.5× their base and chain XP for the rest of the day, shown as **focus +X** in the check-in breakdown. The dashboard marks it with a **×1.5** badge. It's chosen once a day, so it doesn't switch mid-day as you catch up.

## Atomic Habits tools

**Never miss twice.** Missing one scheduled day doesn't break a streak if you complete the next scheduled day. The dashboard marks a habit that's relying on this with a **don't miss twice** badge. Two misses in a row reset the streak. A habit can be forgiven at most once every 7 scheduled days, recorded as `graceUsed` in its note. Using a forgiven day unlocks the Phoenix achievement.

**2-minute version.** Under **Make it easier** in the sub-habit editor, set a **2-minute** version (for example, *read 1 page*), saved as `min`. The sub-habit then gets a **2′** button next to its check-in button. It completes the sub-habit and keeps the streak, but earns base XP only, with no streak, water, revision, chain, focus, combo or random bonus. During a slump the 2′ button is highlighted.

**Cue.** Set a **Cue** for a sub-habit, such as *after coffee, at my desk*, saved as `cue`. It's shown under the sub-habit's name until it's done, in its reminder, and in **Check in habit…**.

**Identity.** In the sub-habit editor, pick **I am** Health, Karma or Skill for each habit (tap it again to clear). It's saved as `identity: health`, `karma` or `skill`, and several habits can share one. Each completed day is a vote for that category. Check-in notifications show **+1 vote · Health**, the Statistics page shows a level and this month's votes per category, and the monthly recap and weekly review include the votes. Other values left from older versions stay in the note but are ignored.

**Reflection.** **Reflect on habit…** creates a note in the reflection folder (default `Reflections`) with `habitReflection: true` and a link to the habit, so it counts toward the Scribe and Loremaster achievements.

**Weekly review.** **Create weekly review** creates a note such as `Reviews/2026-W52.md`. It contains each habit's completed and scheduled days for the week, overall rate, perfect days, forgiven days, the focus habit and identity votes, followed by three prompts. On Sunday from 18:00 a notice offers to create it; this can be turned off under **Settings → Reflection and review**.

**One Line a Day.** If the [One Line a Day](https://github.com/aykioda/oneline-journal) plugin is enabled, the weekly review includes a **Journal** section with that week's morning and evening lines, with ⭐ on highlighted days. Turn it off with **Include in weekly reviews** under **Settings → One Line a Day**.

**Morning line first.** While One Line a Day is enabled, check-ins stay locked each day until that day's morning line is written. The dashboard shows a banner with a **Write** button that opens One Line a Day's morning prompt, and a check-in from the dashboard, the **Check in habit…** command, a reminder or a link shows the same prompt instead. Check-ins unlock as soon as the line is saved. Turn this off with **Morning line before check-ins** under **Settings → One Line a Day**. Without One Line a Day, nothing that depends on it is active and its settings are hidden.

## For other plugins

Habit Radar exposes a small API at `app.plugins.plugins['habit-radar'].api`:

- `getDailyCompletion(dates)` takes one `YYYY-MM-DD` date or a list of them and resolves to `{ [date]: { scheduled, completed, percent } }`, the same numbers as the dashboard's daily completion ring. One Line a Day uses it to record `habit-completion`.

## Protocol URL

Use `obsidian://habit-radar?habit=<habit-name>` to check in the first sub-habit of a matching habit. Add `sub=<name-or-1-based-index>` to select a sub-habit, or `open=1` to reveal the dashboard after the check-in.

`obsidian://habit-radar?open=1` on its own opens the dashboard without checking anything in.

### Location reminders on iOS

Obsidian plugins can't track location or send notifications while Obsidian is closed, so use an iOS Shortcuts automation:

1. In **Shortcuts → Automation**, tap **+** and choose **Arrive** (or **Leave**).
2. Choose the location, set **Time Range** to the hours you want (for example 06:00–09:00), and choose **Run Immediately**.
3. Add an action:
   - **Show Notification** with text such as *Gym: warm up*, for a reminder only. Tapping it opens Shortcuts, not Obsidian.
   - **Open URLs** with `obsidian://habit-radar?open=1` to open the dashboard when you arrive.
   - **Open URLs** with `obsidian://habit-radar?habit=Gym&sub=Warm%20up` to check the sub-habit in automatically when you arrive.

If the phone is locked when the automation runs, iOS shows a notification to tap before it opens Obsidian.

## Updates and changes

### Version 4.0.0

- Added the **Add water** command and dashboard button. Water entries are written to the configured daily note.
- Added randomized XP rewards, third- and fifth-habit daily combo bonuses, streak milestones, and a detailed XP result on check-in.
- Made monthly XP the primary dashboard progress display, with lifetime XP shown secondarily and at-risk XP called out.
- Added stable slot IDs to preserve sub-habit progress across reorderings and serialized frontmatter writes to help prevent overlapping saves.
- Improved timezone refresh behavior and fixed non-negotiable XP reversal across midnight and month boundaries.
- Cleaned up unused code and shortened comments.