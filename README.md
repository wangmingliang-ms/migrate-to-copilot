# Copilot Session Importer

A GitHub Copilot Canvas plugin for browsing, filtering, previewing, importing, and opening local coding-agent sessions from **Codex**, **Claude Code**, **Copilot CLI**, **Copilot ACP**, **VS Code Copilot**, and **Copilot SDK** inside GitHub Copilot.

![Session Importer list view](assets/screenshot-list.png)

## Features

- **Unified multi-provider discovery**: Automatically scans `~/.codex/sessions/`, `~/.claude/projects/`, and `~/.copilot/session-state/`, skipping subagent rollouts and deduplicating rolled-over segments.
- **Workspace & Git worktree grouping**: Resolves Git worktrees back to their canonical main repository so all worktrees of a project group and filter cleanly under one workspace (organized into **Projects**, **Other Folders**, and **Temporary & Chats**).
- **Direct Open vs. External Import**:
  - **Copilot CLI / ACP / VS Code / SDK**: Click **Open in App** to open directly in GitHub Copilot App via `ghapp://sessions/<id>` — lossless and zero duplication.
  - **Codex / Claude Code**: Click **Import** to convert conversation history (user/assistant messages, paired tool invocations/results, optional inline images) into a brand-new Copilot session via `session.rpc.history.importConversation`, then click **Open in Copilot App**.
- **Conversation preview & management**: Inspect turns before importing, track `✓ Imported` status persistently, and right-click any session to **Open in Copilot App**, **Copy Session ID**, **Copy File Path**, **Open in File Explorer**, or **Delete Session**.
- **Fast lazy loading**: Stat-only reverse-chronological index with paginated hydration and non-blocking background per-provider and workspace counts.

![Session Importer preview drawer](assets/screenshot-preview.png)

## Requirements

- GitHub Copilot App or Copilot CLI with Canvas and `session.history.importConversation` support
- Zero external npm dependencies (runs on the bundled Node.js runtime in the Copilot extension host)

## Installation

### Option 1: Via Marketplace (recommended)

```bash
copilot plugin marketplace add wangmingliang-ms/copilot-session-importer
copilot plugin install session-importer@copilot-session-importer
```

### Option 2: Direct Install from GitHub

```bash
copilot plugin install wangmingliang-ms/copilot-session-importer
```

## Usage

1. **Open the Canvas** in GitHub Copilot App or Copilot CLI:
   ```text
   open_canvas session-importer
   ```
   Or ask Copilot: *"Open the Session Importer canvas"*.
2. **Filter & Find Sessions**:
   - Use the **search bar** to match title, workspace, repository, branch, or model.
   - Use the **Workspace** dropdown and **Provider** shortcut pills independently or together.
   - Click **View** to switch grouping (`None (Newest First)`, `Workspace / Folder`, `Provider`, `Date`) or toggle **Hide Copilot App** / **Hide Imported**.
3. **Preview, Open, or Import**:
   - Click any row (or **Preview**) to inspect the conversation in the right-hand drawer.
   - For **Copilot CLI / ACP / VS Code / SDK** sessions, click **Open in App** to open directly in GitHub Copilot App.
   - For **Codex / Claude Code** sessions, click **Import** (or configure options in the preview drawer) to create a new Copilot session, then click **Open in Copilot App** in the confirmation dialog.
4. **Right-Click Context Menu**:
   - Right-click any session for **Open in Copilot App**, **Import into New Session**, **Import Text Only**, **Preview**, **Copy Session ID**, **Copy File Path**, **Open in File Explorer**, or **Delete Session…**.

## Running Tests

```bash
node --test extensions/session-importer/test/session-importer.test.mjs
```

## License

MIT
