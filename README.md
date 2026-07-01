# pi-kanban

A full **TUI Kanban board** for GitHub Issues, built as a [pi](https://github.com/earendil-works/pi) extension.

Adds project-management fields to your GitHub Issues — **status, priority, estimated / actual timepoints** (1 tp = 30 min), and **due dates** — without leaving your terminal.

```
╔══════════════════════════════════════════════════════════════╗
║  🗂  Kanban  ·  owner/repo  ·  15 issues  ·  ? help          ║
╠═══════════╦══════════════╦══════════╦═════════════════════╣
║  BACKLOG  ║  IN PROGRESS ║   DONE   ║      CANCELED        ║
║   (5)     ║     (3)      ║   (6)    ║        (1)           ║
╠═══════════╬══════════════╬══════════╬═════════════════════╣
║ ▶ #12     ║  #7          ║  #3      ║  #11                 ║
║  Fix bug  ║  Add auth    ║  Setup   ║  Old feature         ║
║  ● urgent ║  ◈ medium    ║  ─       ║  ─                   ║
║  3/4tp    ║  2/6tp       ║  2/2tp   ║  ─                   ║
║  due 7/4  ║  due 8/1     ║  ─       ║  ─                   ║
╚═══════════╩══════════════╩══════════╩═════════════════════╝
  ← → columns  ↑↓ cards  Enter: edit  Ctrl+P: palette  ?: help
```

---

## How It Works

| Field | Where stored |
|-------|-------------|
| **Status** | GitHub label: `status:backlog` / `status:in-progress` / `status:done` / `status:canceled` |
| **Priority** | GitHub label: `priority:urgent` / `priority:high` / `priority:medium` / `priority:low` |
| **Estimated timepoints** | Hidden HTML comment block in issue body |
| **Actual timepoints** | Same hidden block |
| **Due date** | Defaults to milestone `dueOn`; overridable in the same hidden block |

The metadata block is invisible when viewing issues on GitHub.com:

```html
<!-- kanban
estimated: 4
actual: 2
due: 2025-08-01
-->
```

---

## Installation

### 1. Install the extension

```bash
pi install ./pi-kanban
```

Or from a published location:

```bash
pi install npm:pi-kanban
# or
pi install git:github.com/yourname/pi-kanban
```

### 2. One-time label setup (per repository)

Open `pi` inside your GitHub repository, then run:

```
/kanban setup
```

This creates 8 labels in your repo:

| Label | Color |
|-------|-------|
| `status:backlog` | lavender |
| `status:in-progress` | blue |
| `status:done` | green |
| `status:canceled` | yellow |
| `priority:urgent` | red |
| `priority:high` | orange |
| `priority:medium` | yellow |
| `priority:low` | light green |

You only need to run setup once per repository. Existing labels are updated to use the correct colors.

---

## Usage

Inside `pi`, from a directory that's a GitHub repository:

```
/kanban
```

The board loads all issues (up to 200) and groups them by `status:*` label. Issues without a status label appear in **Backlog** by default.

---

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `← →` | Switch column |
| `↑ ↓` | Navigate cards within column |
| `Enter` / `e` | Edit issue (status, priority, timepoints, due date) |
| `Ctrl+P` / `:` | Open command palette (fuzzy search all actions) |
| `m` / `M` | Quick-move card to next / previous column |
| `b` | Quick-set status → Backlog |
| `p` | Quick-set status → In Progress |
| `d` | Quick-set status → Done |
| `c` | Quick-set status → Canceled |
| `1` | Quick-set priority → Urgent |
| `2` | Quick-set priority → High |
| `3` | Quick-set priority → Medium |
| `4` | Quick-set priority → Low |
| `t` | Edit estimated timepoints |
| `D` | Edit due date |
| `o` | Open selected issue in browser |
| `r` | Refresh board from GitHub |
| `n` | Create new issue (opens browser) |
| `?` | Toggle keyboard shortcut help |
| `q` / `Esc` | Close board |

### Command Palette (`Ctrl+P` or `:`)

Type to fuzzy-filter all available actions. Useful if you forget a shortcut.

---

## Requirements

- [`gh`](https://cli.github.com/) (GitHub CLI) — must be authenticated (`gh auth login`)
- `git` — to auto-detect the current repository
- `pi` ≥ 0.74.0

---

## Timepoints

1 timepoint = **30 minutes**.

- **Estimated tp** — planned effort (set when creating/planning)
- **Actual tp** — actual time spent (update as you work)

Cards display `actual/estimated tp` on the board. Estimated-only shows `/Ntp`; actual-only shows `Ntp`.

---

## Due Dates

- If the issue has a **milestone** with a due date, that date is shown by default.
- You can set a per-issue **due date override** via the edit menu (`Enter` → Due date) or `D` shortcut.
- Override is stored invisibly in the issue body; clearing it (blank input) falls back to the milestone date.
- **Overdue** dates (past today, on open issues) are highlighted in red.

---

## License

MIT
