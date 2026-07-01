/**
 * pi-kanban — TUI Kanban board backed by GitHub Issues
 *
 * Each issue carries extra project-management fields via:
 *   - GitHub labels  → status (backlog/in-progress/done/canceled)
 *                    → priority (urgent/high/medium/low)
 *   - Hidden HTML comment block in issue body → estimated/actual timepoints, due-date override
 *
 * Commands:
 *   /kanban          → Open the interactive board
 *   /kanban setup    → Create kanban labels in the current GitHub repo
 */

import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, DynamicBorder, getSelectListTheme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  fuzzyFilter,
  Input,
  Key,
  matchesKey,
  type SelectItem,
  SelectList,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { exec as execChild } from "node:child_process";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type KanbanStatus = "backlog" | "in-progress" | "done" | "canceled";
export type KanbanPriority = "urgent" | "high" | "medium" | "low";

export const STATUSES: KanbanStatus[] = ["backlog", "in-progress", "done", "canceled"];
export const PRIORITIES: KanbanPriority[] = ["urgent", "high", "medium", "low"];

export interface KanbanMeta {
  estimated: number | null;
  actual: number | null;
  due: string | null; // ISO date override, e.g. "2025-08-01"
}

export interface GhLabel {
  name: string;
  color?: string;
}

export interface GhMilestone {
  title: string;
  dueOn: string | null; // ISO date string or null
}

export interface KanbanIssue {
  number: number;
  title: string;
  body: string;
  state: string; // "OPEN" | "CLOSED"
  labels: GhLabel[];
  milestone: GhMilestone | null;
  assignees: { login: string }[];
  url: string;
  // Derived fields
  status: KanbanStatus;
  priority: KanbanPriority | null;
  meta: KanbanMeta;
  dueDate: string | null; // resolved: meta.due ?? milestone.dueOn
}

// Board state passed around
export interface BoardState {
  repo: string;
  cwd: string;
  issues: KanbanIssue[];
  colIndex: number; // 0–3
  rowIndex: number; // within column
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 2 — Metadata helpers
// ─────────────────────────────────────────────────────────────────────────────

const KANBAN_BLOCK_RE = /<!--\s*kanban\s*([\s\S]*?)-->/i;

export function parseKanbanMeta(body: string): KanbanMeta {
  const match = KANBAN_BLOCK_RE.exec(body);
  if (!match) return { estimated: null, actual: null, due: null };

  const block = match[1]!;
  const get = (key: string): string | null => {
    const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "im").exec(block);
    return m ? m[1]!.trim() : null;
  };

  const estimatedRaw = get("estimated");
  const actualRaw = get("actual");
  const dueRaw = get("due");

  return {
    estimated: estimatedRaw ? parseInt(estimatedRaw, 10) || null : null,
    actual: actualRaw ? parseInt(actualRaw, 10) || null : null,
    due: dueRaw && /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? dueRaw : null,
  };
}

export function serializeKanbanMeta(body: string, meta: KanbanMeta): string {
  const lines: string[] = ["<!-- kanban"];
  if (meta.estimated !== null) lines.push(`estimated: ${meta.estimated}`);
  if (meta.actual !== null) lines.push(`actual: ${meta.actual}`);
  if (meta.due !== null) lines.push(`due: ${meta.due}`);
  lines.push("-->");
  const block = lines.join("\n");

  if (KANBAN_BLOCK_RE.test(body)) {
    return body.replace(KANBAN_BLOCK_RE, block);
  }
  return body ? `${body}\n\n${block}` : block;
}

export function extractStatus(labels: GhLabel[]): KanbanStatus {
  for (const l of labels) {
    if (l.name === "status:backlog") return "backlog";
    if (l.name === "status:in-progress") return "in-progress";
    if (l.name === "status:done") return "done";
    if (l.name === "status:canceled") return "canceled";
  }
  return "backlog"; // default
}

export function extractPriority(labels: GhLabel[]): KanbanPriority | null {
  for (const l of labels) {
    if (l.name === "priority:urgent") return "urgent";
    if (l.name === "priority:high") return "high";
    if (l.name === "priority:medium") return "medium";
    if (l.name === "priority:low") return "low";
  }
  return null;
}

function resolveDueDate(meta: KanbanMeta, milestone: GhMilestone | null): string | null {
  if (meta.due) return meta.due;
  if (milestone?.dueOn) {
    // GitHub returns full ISO datetime; keep only the date part
    return milestone.dueOn.slice(0, 10);
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 3 — GitHub data layer
// ─────────────────────────────────────────────────────────────────────────────

function parseGitHubRepo(remoteUrl: string): string | undefined {
  const ssh = remoteUrl.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/);
  if (ssh) return ssh[1];
  const https = remoteUrl.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/);
  if (https) return https[1];
  return undefined;
}

async function detectRepo(pi: ExtensionAPI, cwd: string): Promise<string | null> {
  const result = await pi.exec("git", ["remote", "-v"], { cwd, timeout: 5_000 });
  if (result.code !== 0) return null;
  for (const line of result.stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    const url = parts[1];
    if (!url) continue;
    const repo = parseGitHubRepo(url);
    if (repo) return repo;
  }
  return null;
}

const GH_JSON_FIELDS = "number,title,body,state,labels,milestone,assignees,url";

export async function fetchIssues(pi: ExtensionAPI, cwd: string, repo: string): Promise<KanbanIssue[]> {
  const result = await pi.exec(
    "gh",
    [
      "issue",
      "list",
      "--repo",
      repo,
      "--state",
      "all",
      "--limit",
      "200",
      "--json",
      GH_JSON_FIELDS,
    ],
    { cwd, timeout: 30_000 },
  );

  if (result.code !== 0) {
    throw new Error(`gh issue list failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }

  const raw: Array<{
    number: number;
    title: string;
    body: string;
    state: string;
    labels: GhLabel[];
    milestone: GhMilestone | null;
    assignees: { login: string }[];
    url: string;
  }> = JSON.parse(result.stdout);

  return raw.map((issue) => {
    const meta = parseKanbanMeta(issue.body ?? "");
    const status = extractStatus(issue.labels);
    const priority = extractPriority(issue.labels);
    const dueDate = resolveDueDate(meta, issue.milestone);
    return { ...issue, meta, status, priority, dueDate };
  });
}

export async function updateIssueStatus(
  pi: ExtensionAPI,
  cwd: string,
  repo: string,
  num: number,
  oldStatus: KanbanStatus | null,
  newStatus: KanbanStatus,
): Promise<void> {
  const args = ["issue", "edit", String(num), "--repo", repo];
  if (oldStatus) args.push("--remove-label", `status:${oldStatus}`);
  args.push("--add-label", `status:${newStatus}`);
  const result = await pi.exec("gh", args, { cwd, timeout: 15_000 });
  if (result.code !== 0) throw new Error(`gh issue edit failed: ${result.stderr.trim()}`);
}

export async function updateIssuePriority(
  pi: ExtensionAPI,
  cwd: string,
  repo: string,
  num: number,
  oldPriority: KanbanPriority | null,
  newPriority: KanbanPriority | null,
): Promise<void> {
  const args = ["issue", "edit", String(num), "--repo", repo];
  if (oldPriority) args.push("--remove-label", `priority:${oldPriority}`);
  if (newPriority) args.push("--add-label", `priority:${newPriority}`);
  if (!oldPriority && !newPriority) return; // nothing to do
  const result = await pi.exec("gh", args, { cwd, timeout: 15_000 });
  if (result.code !== 0) throw new Error(`gh issue edit failed: ${result.stderr.trim()}`);
}

export async function updateIssueBody(
  pi: ExtensionAPI,
  cwd: string,
  repo: string,
  num: number,
  newBody: string,
): Promise<void> {
  const result = await pi.exec("gh", ["issue", "edit", String(num), "--repo", repo, "--body", newBody], {
    cwd,
    timeout: 15_000,
  });
  if (result.code !== 0) throw new Error(`gh issue edit failed: ${result.stderr.trim()}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Setup labels (Step 7 data)
// ─────────────────────────────────────────────────────────────────────────────

const KANBAN_LABELS: Array<{ name: string; color: string; description: string }> = [
  { name: "status:backlog", color: "d4c5f9", description: "Kanban: Backlog" },
  { name: "status:in-progress", color: "0075ca", description: "Kanban: In Progress" },
  { name: "status:done", color: "0e8a16", description: "Kanban: Done" },
  { name: "status:canceled", color: "e4e669", description: "Kanban: Canceled" },
  { name: "priority:urgent", color: "b60205", description: "Priority: Urgent" },
  { name: "priority:high", color: "d93f0b", description: "Priority: High" },
  { name: "priority:medium", color: "fbca04", description: "Priority: Medium" },
  { name: "priority:low", color: "c2e0c6", description: "Priority: Low" },
];

export async function setupLabels(
  pi: ExtensionAPI,
  cwd: string,
  repo: string,
  onProgress: (msg: string) => void,
): Promise<{ created: number; updated: number; errors: string[] }> {
  // Fetch existing labels
  const listResult = await pi.exec("gh", ["label", "list", "--repo", repo, "--json", "name", "--limit", "200"], {
    cwd,
    timeout: 10_000,
  });

  const existingNames = new Set<string>();
  if (listResult.code === 0) {
    const existing: { name: string }[] = JSON.parse(listResult.stdout);
    for (const l of existing) existingNames.add(l.name);
  }

  let created = 0;
  let updated = 0;
  const errors: string[] = [];

  for (const label of KANBAN_LABELS) {
    const exists = existingNames.has(label.name);
    onProgress(`${exists ? "Updating" : "Creating"} label: ${label.name}`);

    const subCmd = exists ? "edit" : "create";
    const args = ["label", subCmd, label.name, "--repo", repo, "--color", label.color, "--description", label.description];
    if (!exists) args.push("--force");

    const result = await pi.exec("gh", args, { cwd, timeout: 10_000 });
    if (result.code !== 0) {
      errors.push(`${label.name}: ${result.stderr.trim() || `exit ${result.code}`}`);
    } else {
      if (exists) updated++;
      else created++;
    }
  }

  return { created, updated, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers — open URL in browser
// ─────────────────────────────────────────────────────────────────────────────

function openUrl(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? `open "${url}"`
      : process.platform === "win32"
        ? `start "" "${url}"`
        : `xdg-open "${url}" 2>/dev/null`;
  execChild(cmd);
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 4 — KanbanBoardComponent
// ─────────────────────────────────────────────────────────────────────────────

const COL_LABELS: Record<KanbanStatus, string> = {
  backlog: "BACKLOG",
  "in-progress": "IN PROGRESS",
  done: "DONE",
  canceled: "CANCELED",
};

const PRIORITY_DOT: Record<KanbanPriority, string> = {
  urgent: "●",
  high: "◆",
  medium: "◈",
  low: "○",
};

function priorityColor(p: KanbanPriority, theme: Theme): (s: string) => string {
  switch (p) {
    case "urgent":
      return (s) => theme.fg("error", s);
    case "high":
      return (s) => theme.fg("warning", s);
    case "medium":
      return (s) => theme.fg("accent", s);
    case "low":
      return (s) => theme.fg("dim", s);
  }
}

function formatTp(meta: KanbanMeta): string {
  const est = meta.estimated;
  const act = meta.actual;
  if (est === null && act === null) return "";
  const parts: string[] = [];
  if (act !== null) parts.push(`${act}tp`);
  if (est !== null) parts.push(`/${est}tp`);
  return parts.join("");
}

function formatDate(d: string | null): string {
  if (!d) return "";
  const date = new Date(d + "T00:00:00");
  const month = date.getMonth() + 1;
  const day = date.getDate();
  return `${month}/${day}`;
}

class KanbanBoardComponent {
  private state: BoardState;
  private theme: Theme;
  private tui: { requestRender(): void; rows?: number };
  private onClose: () => void;
  private onAction: (action: BoardAction) => Promise<void>;
  private showHelp = false;
  private cachedWidth = 0;
  private cachedLines: string[] = [];
  private version = 0;
  private cachedVersion = -1;

  constructor(
    state: BoardState,
    theme: Theme,
    tui: { requestRender(): void; rows?: number },
    onClose: () => void,
    onAction: (action: BoardAction) => Promise<void>,
  ) {
    this.state = state;
    this.theme = theme;
    this.tui = tui;
    this.onClose = onClose;
    this.onAction = onAction;
  }

  setState(state: BoardState): void {
    this.state = state;
    this.invalidate();
  }

  invalidate(): void {
    this.version++;
    this.cachedLines = [];
    this.cachedWidth = 0;
  }

  private colIssues(status: KanbanStatus): KanbanIssue[] {
    return this.state.issues.filter((i) => i.status === status);
  }

  private selectedIssue(): KanbanIssue | null {
    const col = STATUSES[this.state.colIndex];
    if (!col) return null;
    const issues = this.colIssues(col);
    return issues[this.state.rowIndex] ?? null;
  }

  handleInput(data: string): void {
    const s = this.state;

    // Close / exit
    if (matchesKey(data, Key.escape) || data === "q") {
      this.onClose();
      return;
    }

    // Toggle help
    if (data === "?") {
      this.showHelp = !this.showHelp;
      this.invalidate();
      this.tui.requestRender();
      return;
    }

    // Navigate columns
    if (matchesKey(data, Key.left)) {
      if (s.colIndex > 0) {
        s.colIndex--;
        s.rowIndex = 0;
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.right)) {
      if (s.colIndex < STATUSES.length - 1) {
        s.colIndex++;
        s.rowIndex = 0;
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }

    // Navigate rows
    const col = STATUSES[s.colIndex];
    const colIssues = col ? this.colIssues(col) : [];
    if (matchesKey(data, Key.up)) {
      if (s.rowIndex > 0) {
        s.rowIndex--;
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.down)) {
      if (s.rowIndex < colIssues.length - 1) {
        s.rowIndex++;
        this.invalidate();
        this.tui.requestRender();
      }
      return;
    }

    const issue = this.selectedIssue();

    // Open in browser
    if (data === "o" && issue) {
      openUrl(issue.url);
      return;
    }

    // Refresh
    if (data === "r") {
      void this.onAction({ type: "refresh" });
      return;
    }

    // New issue
    if (data === "n") {
      const url = `https://github.com/${this.state.repo}/issues/new`;
      openUrl(url);
      return;
    }

    // Edit (Enter)
    if ((matchesKey(data, Key.enter) || data === "e") && issue) {
      void this.onAction({ type: "edit", issue });
      return;
    }

    // Command palette
    if (data === ":" || matchesKey(data, Key.ctrl("p"))) {
      void this.onAction({ type: "palette" });
      return;
    }

    // Quick move: next column
    if (data === "m" && issue) {
      const nextIdx = (STATUSES.indexOf(issue.status) + 1) % STATUSES.length;
      void this.onAction({ type: "setStatus", issue, newStatus: STATUSES[nextIdx]! });
      return;
    }
    // Quick move: prev column
    if (data === "M" && issue) {
      const prevIdx = (STATUSES.indexOf(issue.status) + STATUSES.length - 1) % STATUSES.length;
      void this.onAction({ type: "setStatus", issue, newStatus: STATUSES[prevIdx]! });
      return;
    }

    // Quick status shortcuts
    if (data === "b" && issue) {
      void this.onAction({ type: "setStatus", issue, newStatus: "backlog" });
      return;
    }
    if (data === "p" && issue) {
      void this.onAction({ type: "setStatus", issue, newStatus: "in-progress" });
      return;
    }
    if (data === "d" && issue) {
      void this.onAction({ type: "setStatus", issue, newStatus: "done" });
      return;
    }
    if (data === "c" && issue) {
      void this.onAction({ type: "setStatus", issue, newStatus: "canceled" });
      return;
    }

    // Quick priority shortcuts
    if (data === "1" && issue) {
      void this.onAction({ type: "setPriority", issue, newPriority: "urgent" });
      return;
    }
    if (data === "2" && issue) {
      void this.onAction({ type: "setPriority", issue, newPriority: "high" });
      return;
    }
    if (data === "3" && issue) {
      void this.onAction({ type: "setPriority", issue, newPriority: "medium" });
      return;
    }
    if (data === "4" && issue) {
      void this.onAction({ type: "setPriority", issue, newPriority: "low" });
      return;
    }

    // Timepoints shortcut
    if (data === "t" && issue) {
      void this.onAction({ type: "editTimepoints", issue });
      return;
    }

    // Due date shortcut
    if (data === "D" && issue) {
      void this.onAction({ type: "editDueDate", issue });
      return;
    }
  }

  render(width: number): string[] {
    if (this.cachedLines.length > 0 && this.cachedWidth === width && this.cachedVersion === this.version) {
      return this.cachedLines;
    }

    const th = this.theme;
    const s = this.state;
    const lines: string[] = [];

    if (this.showHelp) {
      lines.push(...this.renderHelp(width));
      this.cachedWidth = width;
      this.cachedVersion = this.version;
      this.cachedLines = lines;
      return lines;
    }

    // ── Header ────────────────────────────────────────────────────────────────
    const totalIssues = s.issues.length;
    const headerText =
      th.fg("accent", th.bold(" 🗂  Kanban")) +
      th.fg("muted", " · ") +
      th.fg("text", s.repo) +
      th.fg("muted", " · ") +
      th.fg("text", `${totalIssues} issue${totalIssues !== 1 ? "s" : ""}`) +
      th.fg("dim", "  ? help  Ctrl+P palette  q quit");
    lines.push(truncateToWidth(headerText, width));
    lines.push(th.fg("borderMuted", "─".repeat(width)));

    // ── Columns ───────────────────────────────────────────────────────────────
    const numCols = STATUSES.length;
    const colWidth = Math.max(Math.floor(width / numCols), 15);
    // Last col gets remainder
    const colWidths = STATUSES.map((_, i) => (i === numCols - 1 ? width - colWidth * (numCols - 1) : colWidth));

    // Column headers
    let cleanHeader = "";
    STATUSES.forEach((status, ci) => {
      const colIssues = this.colIssues(status);
      const label = COL_LABELS[status];
      const count = `(${colIssues.length})`;
      const isActive = ci === s.colIndex;
      const raw = ` ${label} ${count} `;
      const w = colWidths[ci]!;
      const truncated = truncateToWidth(raw, w);
      const pad = w - visibleWidth(truncated);
      const styled = isActive ? th.fg("accent", th.bold(truncated)) : th.fg("muted", truncated);
      cleanHeader += styled + " ".repeat(Math.max(0, pad));
    });
    lines.push(truncateToWidth(cleanHeader, width));
    lines.push(th.fg("borderMuted", "─".repeat(width)));

    // ── Cards ─────────────────────────────────────────────────────────────────
    // Determine max rows to show based on terminal height
    const maxRows = Math.max(3, ((this.tui as { rows?: number }).rows ?? 24) - 8);
    const cardHeight = 4; // lines per card
    const maxCards = Math.floor(maxRows / cardHeight);

    // Compute visible window per column
    const windows = STATUSES.map((status, ci) => {
      const colIssues = this.colIssues(status);
      const selectedRow = ci === s.colIndex ? s.rowIndex : 0;
      const start = Math.max(0, selectedRow - Math.floor(maxCards / 2));
      const end = Math.min(colIssues.length, start + maxCards);
      return { start: Math.max(0, end - maxCards), end };
    });

    // Render cards row by row (each card = 4 lines)
    for (let cardLine = 0; cardLine < maxCards * cardHeight; cardLine++) {
      const cardIdx = Math.floor(cardLine / cardHeight);
      const lineInCard = cardLine % cardHeight;

      let row = "";
      STATUSES.forEach((status, ci) => {
        const colIssues = this.colIssues(status);
        const w = colWidths[ci]!;
        const win = windows[ci]!;
        const issueIdx = win.start + cardIdx;
        const issue = colIssues[issueIdx];
        const isSelected = ci === s.colIndex && issueIdx === s.rowIndex;

        if (!issue) {
          row += " ".repeat(w);
          return;
        }

        const cell = this.renderCardLine(issue, lineInCard, w, isSelected);
        row += cell;
      });
      lines.push(truncateToWidth(row, width));
    }

    // ── Footer ────────────────────────────────────────────────────────────────
    lines.push(th.fg("borderMuted", "─".repeat(width)));
    const sel = this.selectedIssue();
    const footerText = sel
      ? th.fg("dim", `  ↑↓ navigate  ←→ column  Enter edit  m move  r refresh  o open  ?: help  Ctrl+P palette`)
      : th.fg("dim", `  ↑↓ navigate  ←→ column  r refresh  n new issue  ? help`);
    lines.push(truncateToWidth(footerText, width));

    this.cachedWidth = width;
    this.cachedVersion = this.version;
    this.cachedLines = lines;
    return lines;
  }

  private renderCardLine(issue: KanbanIssue, lineInCard: number, w: number, isSelected: boolean): string {
    const th = this.theme;
    const CARD_PADDING = 1;
    const innerW = w - CARD_PADDING * 2;

    let content = "";
    switch (lineInCard) {
      case 0: {
        // Issue number + title
        const num = th.fg(isSelected ? "accent" : "muted", `#${issue.number}`);
        const title = isSelected ? th.fg("text", th.bold(issue.title)) : th.fg("text", issue.title);
        const prefix = isSelected ? th.fg("accent", "▶ ") : "  ";
        const numStr = `#${issue.number} `;
        const maxTitle = innerW - visibleWidth(numStr) - 2;
        const truncTitle = truncateToWidth(issue.title, maxTitle > 4 ? maxTitle : 4, "…");
        const styledTitle = isSelected ? th.fg("text", th.bold(truncTitle)) : th.fg("text", truncTitle);
        content = prefix + num + " " + styledTitle;
        break;
      }
      case 1: {
        // Priority + assignees
        if (issue.priority) {
          const dot = PRIORITY_DOT[issue.priority];
          const colorFn = priorityColor(issue.priority, th);
          const priLabel = `${issue.priority}`;
          content = "  " + colorFn(dot) + " " + th.fg("muted", priLabel);
        } else {
          content = "  " + th.fg("dim", "─ no priority");
        }
        break;
      }
      case 2: {
        // Timepoints
        const tp = formatTp(issue.meta);
        if (tp) {
          content = "  " + th.fg("muted", `${tp}`);
          // Add 30-min hint
          const mins = issue.meta.estimated ? ` (${issue.meta.estimated * 30}m)` : "";
          content += th.fg("dim", mins);
        } else {
          content = "  " + th.fg("dim", "─ no estimate");
        }
        break;
      }
      case 3: {
        // Due date + separator
        const due = issue.dueDate;
        if (due) {
          const today = new Date().toISOString().slice(0, 10);
          const isOverdue = due < today && issue.status !== "done" && issue.status !== "canceled";
          const dateStr = `due ${formatDate(due)}`;
          content = "  " + (isOverdue ? th.fg("error", dateStr) : th.fg("dim", dateStr));
        } else {
          content = "  " + th.fg("dim", "─ no due date");
        }
        break;
      }
    }

    // Highlight selected card background
    const pad = " ".repeat(CARD_PADDING);
    const rawContent = pad + content;
    const visible = visibleWidth(pad + content.replace(/\x1b\[[0-9;]*m/g, ""));
    // Pad to column width
    const totalPad = Math.max(0, w - visible);
    const line = rawContent + " ".repeat(totalPad);

    if (isSelected) {
      return th.bg("selectedBg", line);
    }
    return line;
  }

  private renderHelp(width: number): string[] {
    const th = this.theme;
    const lines: string[] = [];

    lines.push("");
    const title = th.fg("accent", th.bold(" Kanban Keyboard Shortcuts "));
    const border = "─".repeat(Math.max(0, (width - visibleWidth(title)) / 2));
    lines.push(truncateToWidth(th.fg("borderMuted", border) + title + th.fg("borderMuted", border), width));
    lines.push("");

    const shortcuts: [string, string][] = [
      ["← →", "Switch column"],
      ["↑ ↓", "Navigate cards"],
      ["Enter / e", "Edit issue fields"],
      ["Ctrl+P / :", "Command palette"],
      ["m / M", "Move card to next/prev column"],
      ["b / p / d / c", "Quick set status"],
      ["1 / 2 / 3 / 4", "Quick set priority (urgent/high/medium/low)"],
      ["t", "Edit timepoints"],
      ["D", "Edit due date"],
      ["o", "Open issue in browser"],
      ["r", "Refresh from GitHub"],
      ["n", "Create new issue (browser)"],
      ["?", "Toggle this help"],
      ["q / Esc", "Close board"],
    ];

    for (const [key, desc] of shortcuts) {
      const keyStr = th.fg("accent", key.padEnd(18));
      const descStr = th.fg("text", desc);
      lines.push(truncateToWidth(`  ${keyStr}  ${descStr}`, width));
    }

    lines.push("");
    lines.push(truncateToWidth(th.fg("dim", "  Press ? to close help"), width));
    lines.push("");
    return lines;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Board actions (discriminated union)
// ─────────────────────────────────────────────────────────────────────────────

type BoardAction =
  | { type: "refresh" }
  | { type: "edit"; issue: KanbanIssue }
  | { type: "palette" }
  | { type: "setStatus"; issue: KanbanIssue; newStatus: KanbanStatus }
  | { type: "setPriority"; issue: KanbanIssue; newPriority: KanbanPriority }
  | { type: "editTimepoints"; issue: KanbanIssue }
  | { type: "editDueDate"; issue: KanbanIssue };

// ─────────────────────────────────────────────────────────────────────────────
// Step 5 — Edit overlay
// ─────────────────────────────────────────────────────────────────────────────

async function showEditMenu(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  issue: KanbanIssue,
  boardComponent: KanbanBoardComponent,
): Promise<void> {
  const slTheme = getSelectListTheme();

  // Build menu items
  const milestoneNote = issue.milestone?.dueOn ? ` (ms: ${formatDate(issue.milestone.dueOn.slice(0, 10))})` : "";
  const items: SelectItem[] = [
    { value: "status", label: "Status", description: `[${issue.status}]` },
    { value: "priority", label: "Priority", description: issue.priority ? `[${issue.priority}]` : "[none]" },
    {
      value: "estimated",
      label: "Estimated timepoints",
      description: issue.meta.estimated !== null ? `[${issue.meta.estimated} tp = ${issue.meta.estimated * 30}m]` : "[not set]",
    },
    {
      value: "actual",
      label: "Actual timepoints",
      description: issue.meta.actual !== null ? `[${issue.meta.actual} tp = ${issue.meta.actual * 30}m]` : "[not set]",
    },
    {
      value: "due",
      label: "Due date",
      description: issue.meta.due ? `[${issue.meta.due}]` : `[from milestone${milestoneNote}]`,
    },
    { value: "open", label: "Open in browser", description: issue.url },
    { value: "close", label: "Close", description: "" },
  ];

  const chosen = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
    container.addChild(
      new Text(
        theme.fg("accent", theme.bold(`  Edit  #${issue.number}: `)) + theme.fg("text", truncateToWidth(issue.title, 40, "…")),
        1,
        0,
      ),
    );
    container.addChild(new Text(theme.fg("dim", `  1 tp = 30 minutes`), 1, 0));
    container.addChild(new Spacer(1));

    const list = new SelectList(items, Math.min(items.length + 2, 12), slTheme);
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(null);
    container.addChild(list);
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

    return {
      render: (w) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data) => {
        list.handleInput(data);
        tui.requestRender();
      },
    };
  });

  if (!chosen || chosen === "close") return;
  if (chosen === "open") {
    openUrl(issue.url);
    return;
  }

  if (chosen === "status") {
    await showStatusPicker(ctx, pi, state, issue, boardComponent);
  } else if (chosen === "priority") {
    await showPriorityPicker(ctx, pi, state, issue, boardComponent);
  } else if (chosen === "estimated") {
    await showTimepointEditor(ctx, pi, state, issue, "estimated", boardComponent);
  } else if (chosen === "actual") {
    await showTimepointEditor(ctx, pi, state, issue, "actual", boardComponent);
  } else if (chosen === "due") {
    await showDueDateEditor(ctx, pi, state, issue, boardComponent);
  }
}

async function showStatusPicker(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  issue: KanbanIssue,
  board: KanbanBoardComponent,
): Promise<void> {
  const slTheme = getSelectListTheme();
  const items: SelectItem[] = STATUSES.map((s) => ({
    value: s,
    label: COL_LABELS[s],
    description: s === issue.status ? "(current)" : "",
  }));

  const chosen = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
    container.addChild(new Text(theme.fg("accent", theme.bold(`  Select Status`)), 1, 0));
    const list = new SelectList(items, items.length + 2, slTheme);
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(null);
    container.addChild(list);
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
    return {
      render: (w) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data) => { list.handleInput(data); tui.requestRender(); },
    };
  });

  if (!chosen) return;
  const newStatus = chosen as KanbanStatus;
  if (newStatus === issue.status) return;

  ctx.ui.notify(`Moving #${issue.number} → ${newStatus}…`, "info");
  try {
    await updateIssueStatus(pi, state.cwd, state.repo, issue.number, issue.status, newStatus);
    // Update local state
    issue.status = newStatus;
    // Re-navigate cursor to new column
    const newColIdx = STATUSES.indexOf(newStatus);
    state.colIndex = newColIdx;
    state.rowIndex = 0;
    board.setState(state);
    ctx.ui.notify(`#${issue.number} moved to ${newStatus}`, "info");
  } catch (e) {
    ctx.ui.notify(`Error: ${(e as Error).message}`, "error");
  }
}

async function showPriorityPicker(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  issue: KanbanIssue,
  board: KanbanBoardComponent,
): Promise<void> {
  const slTheme = getSelectListTheme();
  const items: SelectItem[] = [
    { value: "none", label: "None", description: "Remove priority" },
    ...PRIORITIES.map((p) => ({
      value: p,
      label: `${PRIORITY_DOT[p]} ${p.charAt(0).toUpperCase() + p.slice(1)}`,
      description: p === issue.priority ? "(current)" : "",
    })),
  ];

  const chosen = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
    container.addChild(new Text(theme.fg("accent", theme.bold(`  Select Priority`)), 1, 0));
    const list = new SelectList(items, items.length + 2, slTheme);
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(null);
    container.addChild(list);
    container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
    return {
      render: (w) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data) => { list.handleInput(data); tui.requestRender(); },
    };
  });

  if (!chosen) return;
  ctx.ui.notify(`Setting priority on #${issue.number}…`, "info");
  try {
    const newPriority = chosen === "none" ? null : (chosen as KanbanPriority);
    await updateIssuePriority(pi, state.cwd, state.repo, issue.number, issue.priority, newPriority as KanbanPriority);
    issue.priority = newPriority;
    board.setState(state);
    ctx.ui.notify(`#${issue.number} priority set to ${newPriority ?? "none"}`, "info");
  } catch (e) {
    ctx.ui.notify(`Error: ${(e as Error).message}`, "error");
  }
}

async function showTimepointEditor(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  issue: KanbanIssue,
  field: "estimated" | "actual",
  board: KanbanBoardComponent,
): Promise<void> {
  const current = issue.meta[field];
  const label = field === "estimated" ? "Estimated timepoints" : "Actual timepoints";
  const value = await ctx.ui.input(`${label} (1 tp = 30 min, blank to clear):`, current !== null ? String(current) : "");

  if (value === undefined) return; // cancelled
  const trimmed = value.trim();
  const num = trimmed === "" ? null : parseInt(trimmed, 10);
  if (trimmed !== "" && (isNaN(num!) || num! < 0)) {
    ctx.ui.notify("Invalid number — must be a non-negative integer", "error");
    return;
  }

  ctx.ui.notify(`Saving…`, "info");
  try {
    const newMeta: KanbanMeta = { ...issue.meta, [field]: num };
    const newBody = serializeKanbanMeta(issue.body ?? "", newMeta);
    await updateIssueBody(pi, state.cwd, state.repo, issue.number, newBody);
    issue.meta = newMeta;
    issue.body = newBody;
    board.setState(state);
    ctx.ui.notify(`#${issue.number} ${field} set to ${num ?? "—"}`, "info");
  } catch (e) {
    ctx.ui.notify(`Error: ${(e as Error).message}`, "error");
  }
}

async function showDueDateEditor(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  issue: KanbanIssue,
  board: KanbanBoardComponent,
): Promise<void> {
  const current = issue.meta.due;
  const milestoneNote = issue.milestone?.dueOn
    ? `  (milestone: ${issue.milestone.dueOn.slice(0, 10)})`
    : "  (no milestone)";

  const value = await ctx.ui.input(`Due date override YYYY-MM-DD${milestoneNote} (blank to use milestone):`, current ?? "");

  if (value === undefined) return;
  const trimmed = value.trim();
  if (trimmed !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    ctx.ui.notify("Invalid date format — use YYYY-MM-DD", "error");
    return;
  }

  ctx.ui.notify("Saving…", "info");
  try {
    const newMeta: KanbanMeta = { ...issue.meta, due: trimmed || null };
    const newBody = serializeKanbanMeta(issue.body ?? "", newMeta);
    await updateIssueBody(pi, state.cwd, state.repo, issue.number, newBody);
    issue.meta = newMeta;
    issue.body = newBody;
    issue.dueDate = resolveDueDate(newMeta, issue.milestone);
    board.setState(state);
    ctx.ui.notify(`#${issue.number} due date set to ${trimmed || "(milestone)"}`, "info");
  } catch (e) {
    ctx.ui.notify(`Error: ${(e as Error).message}`, "error");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 5b — Command Palette
// ─────────────────────────────────────────────────────────────────────────────

interface PaletteAction {
  id: string;
  label: string;
  shortcut: string;
  requiresIssue: boolean;
  execute: (ctx: ExtensionCommandContext, pi: ExtensionAPI, state: BoardState, board: KanbanBoardComponent, issue: KanbanIssue | null) => Promise<void> | void;
}

function buildPaletteActions(): PaletteAction[] {
  return [
    {
      id: "status-backlog",
      label: "Move to Backlog",
      shortcut: "b",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickStatus(ctx, pi, state, board, issue, "backlog");
      },
    },
    {
      id: "status-in-progress",
      label: "Move to In Progress",
      shortcut: "p",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickStatus(ctx, pi, state, board, issue, "in-progress");
      },
    },
    {
      id: "status-done",
      label: "Move to Done",
      shortcut: "d",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickStatus(ctx, pi, state, board, issue, "done");
      },
    },
    {
      id: "status-canceled",
      label: "Move to Canceled",
      shortcut: "c",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickStatus(ctx, pi, state, board, issue, "canceled");
      },
    },
    {
      id: "priority-urgent",
      label: "Set Priority: Urgent",
      shortcut: "1",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickPriority(ctx, pi, state, board, issue, "urgent");
      },
    },
    {
      id: "priority-high",
      label: "Set Priority: High",
      shortcut: "2",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickPriority(ctx, pi, state, board, issue, "high");
      },
    },
    {
      id: "priority-medium",
      label: "Set Priority: Medium",
      shortcut: "3",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickPriority(ctx, pi, state, board, issue, "medium");
      },
    },
    {
      id: "priority-low",
      label: "Set Priority: Low",
      shortcut: "4",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await applyQuickPriority(ctx, pi, state, board, issue, "low");
      },
    },
    {
      id: "edit-timepoints",
      label: "Edit Timepoints…",
      shortcut: "t",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await showTimepointEditor(ctx, pi, state, issue, "estimated", board);
      },
    },
    {
      id: "edit-due-date",
      label: "Edit Due Date…",
      shortcut: "D",
      requiresIssue: true,
      execute: async (ctx, pi, state, board, issue) => {
        if (!issue) return;
        await showDueDateEditor(ctx, pi, state, issue, board);
      },
    },
    {
      id: "open-browser",
      label: "Open in Browser",
      shortcut: "o",
      requiresIssue: true,
      execute: (_ctx, _pi, _state, _board, issue) => {
        if (issue) openUrl(issue.url);
      },
    },
    {
      id: "refresh",
      label: "Refresh Board",
      shortcut: "r",
      requiresIssue: false,
      execute: async (ctx, pi, state, board) => {
        ctx.ui.notify("Refreshing…", "info");
        try {
          const fresh = await fetchIssues(pi, state.cwd, state.repo);
          state.issues = fresh;
          state.rowIndex = Math.min(state.rowIndex, Math.max(0, fresh.filter((i) => i.status === STATUSES[state.colIndex]).length - 1));
          board.setState(state);
        } catch (e) {
          ctx.ui.notify(`Refresh failed: ${(e as Error).message}`, "error");
        }
      },
    },
    {
      id: "new-issue",
      label: "Create New Issue…",
      shortcut: "n",
      requiresIssue: false,
      execute: (_ctx, _pi, state) => {
        openUrl(`https://github.com/${state.repo}/issues/new`);
      },
    },
    {
      id: "setup-labels",
      label: "Setup Kanban Labels…",
      shortcut: "",
      requiresIssue: false,
      execute: async (ctx, pi, state) => {
        ctx.ui.notify("Creating kanban labels…", "info");
        const result = await setupLabels(pi, state.cwd, state.repo, (msg) => ctx.ui.notify(msg, "info"));
        ctx.ui.notify(
          `Labels ready: ${result.created} created, ${result.updated} updated` +
            (result.errors.length > 0 ? `, ${result.errors.length} errors` : ""),
          result.errors.length > 0 ? "warning" : "info",
        );
      },
    },
    {
      id: "close",
      label: "Close Board",
      shortcut: "q",
      requiresIssue: false,
      execute: () => {
        // handled by caller returning "close"
      },
    },
  ];
}

// Palette component — text filter + SelectList
class PaletteComponent {
  private input: Input;
  private list: SelectList;
  private allActions: PaletteAction[];
  private hasIssue: boolean;
  private tui: { requestRender(): void };
  private theme: Theme;
  private allItems: SelectItem[];
  private cachedWidth = 0;
  private cachedLines: string[] = [];

  onSelect?: (actionId: string) => void;
  onCancel?: () => void;

  constructor(
    actions: PaletteAction[],
    hasIssue: boolean,
    theme: Theme,
    tui: { requestRender(): void },
  ) {
    this.allActions = actions;
    this.hasIssue = hasIssue;
    this.theme = theme;
    this.tui = tui;

    this.allItems = actions.map((a) => ({
      value: a.id,
      label: a.label,
      description: a.shortcut ? `[${a.shortcut}]` : "",
    }));

    const slTheme = getSelectListTheme();
    this.list = new SelectList(this.allItems, Math.min(this.allItems.length, 15), slTheme);
    this.list.onSelect = (item) => this.onSelect?.(item.value);
    this.list.onCancel = () => this.onCancel?.();

    this.input = new Input();
    this.input.onSubmit = () => {
      const sel = this.list.getSelectedItem();
      if (sel) this.onSelect?.(sel.value);
    };
    this.input.onEscape = () => this.onCancel?.();
  }

  handleInput(data: string): void {
    // Escape cancels
    if (matchesKey(data, Key.escape)) {
      this.onCancel?.();
      return;
    }

    // Arrow keys go to list
    if (matchesKey(data, Key.up) || matchesKey(data, Key.down) || matchesKey(data, Key.enter)) {
      this.list.handleInput(data);
      this.tui.requestRender();
      return;
    }

    // Otherwise, route to input and update filter
    const before = this.input.getValue();
    this.input.handleInput(data);
    const after = this.input.getValue();

    if (before !== after) {
      this.updateFilter(after);
    }

    this.tui.requestRender();
  }

  private updateFilter(query: string): void {
    const q = query.toLowerCase().trim();
    if (!q) {
      this.list.setFilter("");
    } else {
      // Use fuzzy match on label + shortcut
      const matched = fuzzyFilter(this.allActions, q, (a) => `${a.label} ${a.shortcut}`);
      const matchedIds = new Set(matched.map((a) => a.id));
      const filteredItems = this.allItems.filter((item) => matchedIds.has(item.value));
      // Rebuild list with only matching items
      const slTheme = getSelectListTheme();
      const newList = new SelectList(filteredItems, Math.min(filteredItems.length + 1, 15), slTheme);
      newList.onSelect = this.list.onSelect;
      newList.onCancel = this.list.onCancel;
      this.list = newList;
    }
    this.invalidate();
  }

  render(width: number): string[] {
    if (this.cachedLines.length > 0 && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const th = this.theme;
    const lines: string[] = [];

    // Border + title
    lines.push(th.fg("borderAccent", "─".repeat(width)));
    lines.push(truncateToWidth(th.fg("accent", th.bold("  Command Palette")), width));
    lines.push("");

    // Filter input
    const inputLines = this.input.render(width - 4);
    const prompt = th.fg("accent", "> ") + th.fg("dim", "(type to filter) ");
    for (const l of inputLines) {
      lines.push(truncateToWidth("  " + prompt + l, width));
    }
    lines.push(th.fg("borderMuted", "─".repeat(width)));

    // Action list
    lines.push(...this.list.render(width));

    lines.push(th.fg("borderMuted", "─".repeat(width)));
    lines.push(truncateToWidth(th.fg("dim", "  ↑↓ navigate  Enter select  Esc cancel"), width));

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = 0;
    this.cachedLines = [];
    this.input.invalidate();
    this.list.invalidate();
  }
}

async function showCommandPalette(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  board: KanbanBoardComponent,
  selectedIssue: KanbanIssue | null,
): Promise<void> {
  const actions = buildPaletteActions();
  const th = ctx.ui.theme;

  const actionId = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
    const palette = new PaletteComponent(actions, selectedIssue !== null, theme, tui);
    palette.onSelect = (id) => done(id);
    palette.onCancel = () => done(null);

    return {
      render: (w) => palette.render(w),
      invalidate: () => palette.invalidate(),
      handleInput: (data) => palette.handleInput(data),
    };
  });

  if (!actionId) return;

  const action = actions.find((a) => a.id === actionId);
  if (!action) return;

  if (actionId === "close") {
    // signal close — we can't call board.onClose here directly
    // caller handles this via a re-dispatch
    return;
  }

  if (action.requiresIssue && !selectedIssue) {
    ctx.ui.notify("No issue selected", "warning");
    return;
  }

  await action.execute(ctx, pi, state, board, selectedIssue);
}

// Helpers used by palette actions
async function applyQuickStatus(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  board: KanbanBoardComponent,
  issue: KanbanIssue,
  newStatus: KanbanStatus,
): Promise<void> {
  if (issue.status === newStatus) return;
  ctx.ui.notify(`Moving #${issue.number} → ${newStatus}…`, "info");
  try {
    await updateIssueStatus(pi, state.cwd, state.repo, issue.number, issue.status, newStatus);
    issue.status = newStatus;
    state.colIndex = STATUSES.indexOf(newStatus);
    state.rowIndex = 0;
    board.setState(state);
    ctx.ui.notify(`#${issue.number} → ${newStatus}`, "info");
  } catch (e) {
    ctx.ui.notify(`Error: ${(e as Error).message}`, "error");
  }
}

async function applyQuickPriority(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  state: BoardState,
  board: KanbanBoardComponent,
  issue: KanbanIssue,
  newPriority: KanbanPriority,
): Promise<void> {
  ctx.ui.notify(`Setting priority on #${issue.number}…`, "info");
  try {
    await updateIssuePriority(pi, state.cwd, state.repo, issue.number, issue.priority, newPriority);
    issue.priority = newPriority;
    board.setState(state);
    ctx.ui.notify(`#${issue.number} priority → ${newPriority}`, "info");
  } catch (e) {
    ctx.ui.notify(`Error: ${(e as Error).message}`, "error");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Step 6 — /kanban command  (& Step 7 — /kanban setup)
// ─────────────────────────────────────────────────────────────────────────────

export default function kanbanExtension(pi: ExtensionAPI): void {
  pi.registerCommand("kanban", {
    description: "Open GitHub Issues Kanban board  |  /kanban setup — create labels",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/kanban requires interactive mode", "error");
        return;
      }

      // ── /kanban setup ─────────────────────────────────────────────────────
      if (args.trim() === "setup") {
        const repo = await detectRepo(pi, ctx.cwd);
        if (!repo) {
          ctx.ui.notify("Not a GitHub repository (no matching git remote)", "error");
          return;
        }

        ctx.ui.notify(`Setting up kanban labels in ${repo}…`, "info");

        const result = await ctx.ui.custom<void>((tui, theme, _kb, done) => {
          const loader = new BorderedLoader(tui, theme, `Creating kanban labels in ${repo}…`);
          loader.onAbort = () => done();

          setupLabels(pi, ctx.cwd, repo, (_msg) => {})
            .then((res) => {
              done();
              if (res.errors.length > 0) {
                ctx.ui.notify(`Setup done with ${res.errors.length} error(s): ${res.errors.join(", ")}`, "warning");
              } else {
                ctx.ui.notify(`✓ ${res.created} label(s) created, ${res.updated} updated in ${repo}`, "info");
              }
            })
            .catch((e: Error) => {
              done();
              ctx.ui.notify(`Setup failed: ${e.message}`, "error");
            });

          return loader;
        });

        return;
      }

      // ── /kanban (main board) ──────────────────────────────────────────────
      const repo = await detectRepo(pi, ctx.cwd);
      if (!repo) {
        ctx.ui.notify("Not a GitHub repository (no matching git remote found)", "error");
        return;
      }

      ctx.ui.setStatus("kanban", `kanban: loading ${repo}…`);

      // Load issues with a loading overlay
      let issues: KanbanIssue[] | null = null;
      let loadError: string | null = null;

      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, `Loading issues from ${repo}…`);
        loader.onAbort = () => {
          loadError = "cancelled";
          done();
        };

        fetchIssues(pi, ctx.cwd, repo)
          .then((result) => {
            issues = result;
            done();
          })
          .catch((e: Error) => {
            loadError = e.message;
            done();
          });

        return loader;
      });

      ctx.ui.setStatus("kanban", undefined);

      if (loadError) {
        ctx.ui.notify(loadError === "cancelled" ? "Kanban cancelled" : `Failed to load issues: ${loadError}`, loadError === "cancelled" ? "info" : "error");
        return;
      }

      if (!issues) return;

      // Build initial board state
      const state: BoardState = {
        repo,
        cwd: ctx.cwd,
        issues,
        colIndex: 0,
        rowIndex: 0,
      };

      ctx.ui.setStatus("kanban", `kanban: ${repo}`);

      // ── Launch board ──────────────────────────────────────────────────────
      let boardComponent: KanbanBoardComponent;

      await ctx.ui.custom<void>(async (tui, theme, _kb, done) => {
        const handleAction = async (action: BoardAction): Promise<void> => {
          switch (action.type) {
            case "refresh": {
              ctx.ui.notify("Refreshing…", "info");
              try {
                const fresh = await fetchIssues(pi, state.cwd, state.repo);
                state.issues = fresh;
                const colIssues = fresh.filter((i) => i.status === STATUSES[state.colIndex]);
                state.rowIndex = Math.min(state.rowIndex, Math.max(0, colIssues.length - 1));
                boardComponent.setState(state);
                tui.requestRender();
              } catch (e) {
                ctx.ui.notify(`Refresh failed: ${(e as Error).message}`, "error");
              }
              break;
            }

            case "edit": {
              await showEditMenu(ctx, pi, state, action.issue, boardComponent);
              tui.requestRender();
              break;
            }

            case "palette": {
              const col = STATUSES[state.colIndex];
              const colIssues = col ? state.issues.filter((i) => i.status === col) : [];
              const sel = colIssues[state.rowIndex] ?? null;
              await showCommandPalette(ctx, pi, state, boardComponent, sel);
              tui.requestRender();
              break;
            }

            case "setStatus": {
              await applyQuickStatus(ctx, pi, state, boardComponent, action.issue, action.newStatus);
              tui.requestRender();
              break;
            }

            case "setPriority": {
              await applyQuickPriority(ctx, pi, state, boardComponent, action.issue, action.newPriority);
              tui.requestRender();
              break;
            }

            case "editTimepoints": {
              await showTimepointEditor(ctx, pi, state, action.issue, "estimated", boardComponent);
              tui.requestRender();
              break;
            }

            case "editDueDate": {
              await showDueDateEditor(ctx, pi, state, action.issue, boardComponent);
              tui.requestRender();
              break;
            }
          }
        };

        boardComponent = new KanbanBoardComponent(state, theme, tui, () => done(), handleAction);

        return {
          render: (w) => boardComponent.render(w),
          invalidate: () => boardComponent.invalidate(),
          handleInput: (data) => {
            boardComponent.handleInput(data);
          },
        };
      });

      ctx.ui.setStatus("kanban", undefined);
    },
  });
}
