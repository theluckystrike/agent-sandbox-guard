# Agent Sandbox Overview

This vault uses **Agent Sandbox Guard** to separate folders into three access zones:

- `Private/` — Blocked from AI coding tools via `.claudeignore`, `.cursorignore`, and `.aiignore`.
- `Reference/` — Read-only context for agents; unexpected external writes trigger alerts.
- `Agent-Scratch/` — Agent-writable working area for drafts and summaries.
