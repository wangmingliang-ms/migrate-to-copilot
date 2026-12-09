# Migrate to Copilot

![Migrate to Copilot](assets/banner.png)

**Migrate to Copilot** is a zero-dependency GitHub Copilot Canvas extension that discovers, groups, previews, and migrates your local coding-agent sessions—across **Codex**, **Claude Code**, **Cursor**, **Gemini CLI**, **Google Antigravity**, **AWS Kiro CLI**, **CodeBuddy / WorkBuddy**, **OpenCode**, **Cline**, **Roo Code**, and **Copilot CLI / ACP / VS Code / SDK**—into GitHub Copilot. Native Copilot sessions open directly in the app via `ghapp://`, while external histories convert cleanly into brand-new Copilot sessions via `session.history.importConversation`, preserving full context and tool calls so you can pick up right where you left off.

## Features

- **Unified multi-provider discovery**: Modular per-provider adapters automatically scan **Codex**, **Claude Code**, **Cursor** (SQLite read-only), **Gemini CLI**, **Google Antigravity**, **AWS Kiro CLI** (SQLite read-only), **CodeBuddy / WorkBuddy**, **OpenCode** (SQLite + legacy JSON), **Cline**, **Roo Code**, and **Copilot CLI / ACP / VS Code / SDK**, skipping subagent rollouts and deduplicating rolled-over segments. Extra provider filter pills appear automatically whenever local sessions are detected.
- **Workspace & Git worktree grouping**: Resolves Git worktrees back to their canonical main repository so all worktrees of a project group and filter cleanly under one workspace (organized into **Projects**, **Other Folders**, and **Temporary & Chats**).
- **Direct Open vs. External Import**:
  - **Copilot CLI / ACP / VS Code / SDK**: Click **Open in App** to open directly in GitHub Copilot App via `ghapp://sessions/<id>` — lossless and zero duplication.
  - **External coding agents**: Click **Import** to convert conversation history (user/assistant messages, paired tool invocations/results, optional inline images) into a brand-new Copilot session via `session.rpc.history.importConversation`, then click **Open in App** (promoted as the rightmost primary action once imported).
- **Opt-in multi-select & bulk operations**: Enable **Multi-select mode** from the **View** menu to show row/group checkboxes and click-to-select (with Shift+Click range select) for bulk **Import**, **Copy IDs**, **Copy Paths**, or **Delete** with live progress indicators.
- **Conversation preview & management**: Inspect turns before importing, track compact `✓ Imported` status inline, and right-click any session to **Open in Copilot App**, **Copy Session ID**, **Copy File Path**, **Open in File Explorer**, or **Delete Session** (SQLite-backed stores are read-only and never deleted).
- **Fast lazy loading**: Stat-only reverse-chronological index with paginated hydration and non-blocking background per-provider and workspace counts.

## Screenshots

![Migrate to Copilot list view](assets/screenshot-list.png)

![Migrate to Copilot preview drawer](assets/screenshot-preview.png)

## Requirements

- GitHub Copilot App or Copilot CLI with Canvas and `session.history.importConversation` support
- Zero external npm dependencies (runs on the bundled Node.js runtime in the Copilot extension host)

## Installation

### Option 1: Via Marketplace (recommended)

```bash
copilot plugin marketplace add wangmingliang-ms/migrate-to-copilot
copilot plugin install migrate-to-copilot@migrate-to-copilot
```

### Option 2: Direct Install from GitHub

```bash
copilot plugin install wangmingliang-ms/migrate-to-copilot
```

## Usage

1. **Open the Canvas** in GitHub Copilot App or Copilot CLI:
   ```text
   open_canvas migrate-to-copilot
   ```
   Or ask Copilot: *"Open the Migrate to Copilot canvas"*.
2. **Filter & Find Sessions**:
   - Use the **search bar** to match title, workspace, repository, branch, or model.
   - Use the **Workspace** dropdown and **Provider** shortcut pills independently or together.
   - Click **View** to switch grouping (`Date` [default: Today / This Week / This Month / Older], `Workspace / Folder`, `Provider`, `None (Flat)`) or toggle **Hide Copilot App** / **Hide Imported**.
3. **Preview, Open, or Import**:
   - Click **Preview** on any row to inspect the conversation in the right-hand drawer.
   - For **Copilot CLI / ACP / VS Code / SDK** sessions, click **Open in App** to open directly in GitHub Copilot App.
   - For external coding-agent sessions (**Codex**, **Claude Code**, **Cursor**, **Gemini CLI**, **Antigravity**, **Kiro**, **CodeBuddy**, **OpenCode**, **Cline**, **Roo Code**), click **Import** to create a new Copilot session, then click **Open in App**.
4. **Multi-Select & Right-Click Actions**:
   - Enable **Multi-select mode** from the **View** menu to click rows or group checkboxes and bulk **Import**, **Copy IDs**, **Copy Paths**, or **Delete**; click **Done** to exit.
   - Right-click any session for **Open in Copilot App**, **Import into New Session**, **Import Text Only**, **Preview**, **Copy Session ID**, **Copy File Path**, **Open in File Explorer**, or **Delete Session…**.

## Running Tests

```bash
node --test com.github.copilot/extensions/migrate-to-copilot/test/migrate-to-copilot.test.mjs
```

## License

MIT
