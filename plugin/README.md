# SmartCompact for Claude Code

SmartCompact compacts long Claude Code sessions earlier, at a pause after a piece of work is finished, so every later request re-reads a smaller context. Once the context passes 200k tokens, it decides at the end of a turn to compact if a commit, passing tests or a completed task happened since the last compaction, then waits until you have been idle for 3 minutes so a discussion is not cut off; a message or command from you cancels it, while a turn started by a background-task notification or another agent's report is judged again when it ends. It waits while tests or the build are failing or errors repeat. It sets no limit of its own: if no piece of work gets finished, the session keeps its context and Claude Code's native auto-compaction applies as usual. A short progress ledger (files changed, latest commit and test result, recorded user requirements and decisions) and the model's last reply are handed back after compaction.

In a 60-task A/B run on Claude Haiku it cut estimated cost by 44% with no loss in hidden acceptance tests; the model missed 6 of 180 recall questions about details mentioned in passing long before. Method and data: [docs/EVALUATION.md](https://github.com/coffeecoproject/SmartCompact/blob/main/docs/EVALUATION.md).

## What it runs, reads and writes

Everything runs locally inside Claude Code. **The plugin makes no network requests, starts no processes, and does not read or change environment variables or Claude Code's settings.**

- **Reads**: the session's token usage; the tool name, input and success of each tool call, to recognize work: file paths from Edit/Write, file paths from Read (to count files re-read after a compaction), Bash command text (to recognize `git commit` and test or build commands, and whether they failed), the `[branch hash] message` line from a commit's output, TodoWrite items and task events, and the text of the model's final reply each turn (to hand it back after a compaction). It reads no credentials or tokens and no file contents, and nothing it reads leaves the machine.
- **Writes**: only the plugin's own storage (`$.store`): per-session state and the progress ledger (file paths, the latest commit line, the latest test command and result, in-progress task names, notes recorded with the `checkpoint` tool, the model's latest reply up to 3,000 characters), the paths of files read before and since the last compaction, and a short decision log. Old session records are pruned automatically.

### What each hook does

All hooks live in one module, `hooks/register.ts`.

- **Session start**: records the context window (for the cost estimate) and registers the `checkpoint` tool and the `/smartcompact` command.
- **`/smartcompact` command**: answers only its own command (`report`, `pause`, `resume`).
- **Tool calls**: answers calls to its own `checkpoint` tool by recording the note. For every other tool it only looks at the result to recognize commits, tests, builds and edited files, and passes the result through unchanged.
- **Task created / completed**: keeps the list of in-progress task names for the ledger.
- **Session start after a compaction**: hands the progress ledger to the model as context the user does not see. Subagent compactions are left alone.
- **Prompt submit**: a message from you (not a background-task notification, another session's or a subagent's message, or another plugin's own) cancels a compaction still waiting for you to go idle. It adds context to the turn, never changes the user's message. Once per cycle, when the context nears the allow line, it adds a one-line reminder to record progress with `checkpoint`; past the allow line, while it waits for a finished piece of work, it reminds the model to mark each finished step with `checkpoint`, again every further 100k tokens.
- **Command run**: a slash command you type cancels a compaction still waiting for you to go idle (slash commands do not pass through prompt submit). It runs only its own `/smartcompact`.
- **Turn complete**: keeps the model's final reply and decides whether to compact. When it should, it waits until the user has been idle for 3 minutes and then compacts the session; a turn that started without the user (a notification, a report) keeps the original time if it should still compact and cancels it if not, for example when the turn edited files; the reply is handed back with the ledger. Where a session cannot compact directly (headless sessions such as the desktop app), it runs the `/compact` command itself, shown as `/compact by SmartCompact`, and supplies SmartCompact's compaction instructions when it runs; it runs no other commands.
- **Compaction**: records the size before and after. It changes only the `/compact` it queued itself: it fills in the instructions, and skips it if it is no longer needed (the user sent a message or command, a later turn decided against it, or the session already compacted). The user's own and native compactions run unchanged, and the result is never rewritten.

## Use

- Install: `/plugin marketplace add coffeecoproject/SmartCompact`, then `/plugin install smartcompact@smartcompact`. It takes effect in new sessions.
- `/smartcompact` (or `/smartcompact report`) shows the lines, recognized milestones and a cost estimate; `/smartcompact pause` and `/smartcompact resume` turn it off and on for the session.
- Settings (optional, empty means default): `allowLineTokens` (200000), `minFreedTokens` (60000), `compactIdleSeconds` (180).
- Remove: `/plugin uninstall smartcompact@smartcompact`.

Full documentation, Pi and Codex versions: https://github.com/coffeecoproject/SmartCompact

License: MIT.
