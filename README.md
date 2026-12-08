# Copilot Session Importer

A GitHub Copilot Canvas extension/plugin for browsing, filtering, previewing, importing, and opening local agent sessions from **Codex**, **Claude Code**, **Copilot CLI**, **Copilot ACP**, **VS Code Copilot**, and **Copilot SDK** inside GitHub Copilot.

## Features

- **Multi-provider discovery & deduplication**: Automatically discovers local sessions from `~/.codex/sessions/`, `~/.claude/projects/`, and `~/.copilot/session-state/` (skipping subagent rollouts and deduplicating rolled-over segments).
- **Workspace & Git worktree grouping**: Resolves Git worktrees back to their canonical main repository so all worktrees of a repo group and filter cleanly under one workspace, organized into Projects, Other Folders, and Temporary/Chats.
- **Native Open in App vs. External Import**:
  - **Copilot CLI / ACP / VS Code / SDK**: Click **Open in App** to open directly in GitHub Copilot App via `ghapp://sessions/<id>` (lossless, no duplication).
  - **Codex / Claude Code**: Click **Import** to convert JSONL conversation history (messages, paired tool invocations/results, optional inline images) into a brand-new Copilot session via `session.rpc.history.importConversation`, then click **Open in Copilot App**.
- **Fast lazy loading**: Stat-only reverse-chronological index with paginated hydration and non-blocking background per-source & workspace counts.
- **Conversation preview & management**: Side-drawer conversation preview, persistent `✓ Imported` badges, right-click actions (**Copy Session ID**, **Copy File Path**, **Open in File Explorer**, **Delete Session**).

## Requirements

- GitHub Copilot CLI / GitHub Copilot App with Canvas and `session.history.importConversation` support
- Node.js 20+ (provided by the Copilot extension host; zero npm dependencies)

## Installation

### Via Marketplace (recommended)

```bash
copilot plugin marketplace add wangmingliang-ms/copilot-session-importer
copilot plugin install session-importer@copilot-session-importer
```

### Direct Install (GitHub repository)

```bash
copilot plugin install wangmingliang-ms/copilot-session-importer
```

## Usage

Open the Canvas in GitHub Copilot App or Copilot CLI:

```text
open_canvas session-importer
```

Or ask Copilot: *"Open the Session Importer canvas"*.

## Running Tests

```bash
node --test extensions/session-importer/test/session-importer.test.mjs
```

## License

MIT
