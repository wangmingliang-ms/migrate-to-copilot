# Migrate to Copilot

A GitHub Copilot Canvas plugin for browsing, filtering, previewing, migrating, and opening local coding-agent sessions from **Codex**, **Claude Code**, **Copilot CLI**, **Copilot ACP**, **VS Code Copilot**, and **Copilot SDK** inside GitHub Copilot.

![Migrate to Copilot list view](assets/screenshot-list.png)

## Features

- **Unified multi-provider discovery**: Automatically scans **Codex**, **Claude Code**, **Cursor**, **Gemini CLI**, **Google Antigravity**, **AWS Kiro CLI**, **CodeBuddy / WorkBuddy**, **OpenCode**, **Cline**, **Roo Code**, and **Copilot CLI / ACP / VS Code / SDK**, skipping subagent rollouts and deduplicating rolled-over segments. Extra provider filter pills appear automatically whenever local sessions are detected.
- **Workspace & Git worktree grouping**: Resolves Git worktrees back to their canonical main repository so all worktrees of a project group and filter cleanly under one workspace (organized into **Projects**, **Other Folders**, and **Temporary & Chats**).
- **Direct Open vs. External Import**:
  - **Copilot CLI / ACP / VS Code / SDK**: Click **Open in App** to open directly in GitHub Copilot App via `ghapp://sessions/<id>` — lossless and zero duplication.
  - **Codex / Claude Code**: Click **Import** to convert conversation history (user/assistant messages, paired tool invocations/results, optional inline images) into a brand-new Copilot session via `session.rpc.history.importConversation`, then click **Open in Copilot App**.
- **Multi-select & bulk operations**: Click rows (with Shift+Click range select) or tri-state group checkboxes to bulk **Import**, **Copy IDs**, **Copy Paths**, or **Delete** with live progress indicators.
- **Conversation preview & management**: Inspect turns before importing, track `✓ Imported` status persistently, and right-click any session to **Open in Copilot App**, **Copy Session ID**, **Copy File Path**, **Open in File Explorer**, or **Delete Session**.
- **Fast lazy loading**: Stat-only reverse-chronological index with paginated hydration and non-blocking background per-provider and workspace counts.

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
   - For **Codex / Claude Code** sessions, click **Import** to create a new Copilot session, then click **Open in Copilot App** in the confirmation dialog.
4. **Multi-Select & Right-Click Actions**:
   - Click rows (or group checkboxes) to multi-select and bulk **Import**, **Copy IDs**, **Copy Paths**, or **Delete**.
   - Right-click any session for **Open in Copilot App**, **Import into New Session**, **Import Text Only**, **Preview**, **Copy Session ID**, **Copy File Path**, **Open in File Explorer**, or **Delete Session…**.

## Running Tests

```bash
node --test com.github.copilot/extensions/migrate-to-copilot/test/migrate-to-copilot.test.mjs
```

## License

MIT
