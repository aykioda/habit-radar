# Habit Radar

Habit Radar is an Obsidian plugin for tracking daily habits through a dashboard, sub-habit check-ins, streaks, and XP. Habit data is stored in Markdown frontmatter in your vault.

## Features

- Daily dashboard with habit search, timeline scheduling, and cooldown-aware check-ins; the weekly tab shows a per-habit completion heat map.
- Sub-habits, including ordered `chain` slots, a weekly timeline in settings, and optional actions that open a URL, note, or Obsidian command.
- Per-habit and overall streaks, completion calendars, and statistics.
- Monthly XP and levels, with lifetime XP tracked separately.
- XP bonuses for streaks, water, chain progress, and daily habit-completion combos. Random rewards can also add XP.
- Optional non-negotiable habits that can remove that date's monthly XP if left incomplete after the cooldown deadline.
- Water tracking stored in the frontmatter of the day's note.
- Daily water and non-negotiable progress cards, plus sub-habit markers and weekly streak indicators.
- A protocol URL for checking in from external shortcuts or widgets.

## Installation

For a manual installation, copy `main.js`, `styles.css`, and `manifest.json` into:

```text
<your-vault>/.obsidian/plugins/habit-radar/
```

Restart or reload Obsidian, then enable **Habit Radar** under **Settings → Community plugins**.

## Setup

1. Create a folder of habit Markdown notes, or choose an existing one.
2. Set that folder in **Settings → Habit Radar Settings → Habit folder**.
3. Open **Open Habit Dashboard** from the command palette or the ribbon icon. Use the dashboard search to find habits, or switch to **This week** to review each habit's completion heat map.
4. Optionally configure water tracking, cooldown times, timezone, Flex Mode, and non-negotiable sub-habits in plugin settings.

The settings tab's **Sub-habit timeline** places each sub-habit on its parent habit's scheduled weekdays and configured time. Click an entry to open its habit note, or use **Edit sub-habits…** to update the schedule.

Habit notes can use frontmatter like this:

```yaml
---
title: Reading
icon: 📚
target: [1, 2, 3, 4, 5]
plannedTime: [07:30, chain]
subHabits: [Read, Write a short summary]
subAction: ["", ""]
---
```

`target` uses weekday numbers from `0` (Sunday) through `6` (Saturday). `plannedTime` accepts `any`, `chain`, a time such as `07:30`, or a time range such as `07:00-08:00`. Add one `subHabits` entry per slot. Habit Radar adds and maintains its XP, streak, completion, and stable slot-ID fields automatically.

## Commands

- **Open Habit Dashboard** — open today's habit dashboard.
- **Edit sub-habits (all habits)** — add, remove, reorder, or configure sub-habits across habit notes.
- **Add water** — add the configured water amount to today's daily note.

## Water tracking

Enable **Enable water bonus** in plugin settings. Set the daily note folder and filename format to match your vault, and choose the frontmatter property that stores water. Water values are in millilitres. The **Water per command (ml)** setting controls the amount added by **Add water** (250 ml by default).

XP water bonuses scale with the logged amount relative to **Water scale**, and are capped by **Max multiplier**. The dashboard displays today's logged water and provides a button to add the configured amount.

## Statistics block

Add a `habit-stats` code block to a note:

````markdown
```habit-stats
days: 30
mode: all
```
````

Supported options:

- `days`: history window from 7 to 180 days (default: 30).
- `mode`: `overall`, `habit`, or `all` (default: `all`).
- `habit`: show a specific habit by its title or filename.

## Protocol URL

Use `obsidian://habit-radar?habit=<habit-name>` to check in the first sub-habit of a matching habit. Add `sub=<name-or-1-based-index>` to select a sub-habit, or `open=1` to reveal the dashboard after the check-in.

## Updates and changes

### Version 4.0.0

- Added the **Add water** command and dashboard button. Water entries are written to the configured daily note.
- Added randomized XP rewards, third- and fifth-habit daily combo bonuses, streak milestones, and a detailed XP result on check-in.
- Made monthly XP the primary dashboard progress display, with lifetime XP shown secondarily and at-risk XP called out.
- Added stable slot IDs to preserve sub-habit progress across reorderings and serialized frontmatter writes to help prevent overlapping saves.
- Improved timezone refresh behavior and fixed non-negotiable XP reversal across midnight and month boundaries.
- Cleaned up unused code and shortened comments.