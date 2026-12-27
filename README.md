# bb-opencode

First-class OpenCode provider for [BB](https://github.com/get-bb/bb).

This is **not** BB’s built-in ACP guest (`acp-opencode` / plugin `provider-acp`). That path runs `opencode acp`. This plugin talks to OpenCode V2's shared background service (the one the OpenCode TUI uses) as provider id `opencode`, shown in the picker as **OpenCode**. Existing ACP threads stay ACP; they are not migrated.

One shared OpenCode background service per host; the plugin attaches to it, or starts it with `opencode serve --service` if none is running. BB threads bind 1:1 to OpenCode sessions. Work is scoped to the project directory. Import is a button you press. Deleting a BB thread does not delete the OpenCode session.

## What you can do

Pick **OpenCode** and use it like Claude-in-BB.

**Chat**
- New thread creates an OpenCode session. Resume is that same session (history is not replayed). If it is still running, BB joins it.
- Stop interrupts the parent and any live Task children.
- Rename in BB writes the title to OpenCode. OpenCode’s own title replaces “New session”; a title you set in BB is kept.
- Follow-ups while a turn is running queue, unless BB’s “steer active thread on Enter” is on, then they inject.
- BB project instructions go with the prompt.

**Model and agent**
- Model picker lists providers you already authenticated in OpenCode. If you don’t pick one, OpenCode’s configured default is used. Reasoning effort is whatever that model actually offers.
- Thread context meter (tokens vs window). Last assistant bubble shows model, reasoning, and agent.
- Agent chip: `build` / `plan` / `orchestrator` and other listed primaries. Change applies on the **next send**, not mid-stream. Default under Tools → OpenCode (needed on iOS). Hidden on ACP OpenCode threads.
- `@name` in the prompt mentions an agent or subagent. It is sent as text; the plugin does not rewrite it into a Task.

**Commands and skills**
- BB’s `/` picker reads `~/.config/opencode/{commands,skills}` and `.opencode/{commands,skills}`.
- `/compact` or `/summarize` compacts. OpenCode auto-compact is not run twice.
- BB project skills are listed in the prompt. This plugin does not write `opencode.json`.

**Permissions and questions**
- Modes: Accept edits / Approve for me / Full access. The footer choice applies on the next OpenCode ask. BB is a ceiling; OpenCode’s once/always and `opencode.json` still apply. Unknown asks are never auto-approved.
- Allow / Deny / Always on BB’s card for bash, file edits, and other tools. Allow and bash output stay on one row.
- Agent questions show as BB pickers.

**History**
- Native **Fork** (checkpoint) and **Edit** (resend from that turn).
- On web: **Revert from here** on a bubble rewinds the OpenCode thread in place; **Redo** in the composer dock. Hidden messages after revert.

**Files**
- Attach local files and images. One unsupported type fails the whole send. A slash plus an attachment is a normal prompt, not a command.

**Timeline**
- Streaming text and thinking. Live bash. File reads, edits/diffs, search/glob, web search/fetch. Retries and errors show as themselves. (OpenCode V2 has no todo tool, so there are no plan steps.)
- Task / `@subagent` work is a nested card on the **parent**. Child thinking and prose stay off the parent. Running Task children of a bound parent are automatically bound to their own threads; historical Task children can be opened manually from **OpenCode Tasks**.

**Import**
- On bb 0.52 or later, go to **Settings → OpenCode → Import OpenCode sessions**. The list shows only root sessions. Select one or more eligible sessions, or use **Select all eligible**. bb suggests an existing project from each original directory; review the assignments and choose a project where needed. Imports run sequentially and restore history without sending a prompt. A single-session import opens its thread on success, including after a retry; batch results stay in Settings, where each imported thread can be opened. **Retry failed** retries only failures from the current batch. Starting a new batch clears the previous report. If a restore did not finish, use **Check status** or **Retry** to continue in the same thread. Closing Settings stops further imports after any in-flight call finishes. Opening a previously imported session returns to its existing thread. Running sessions and sessions with missing directories cannot be newly imported. To open a child separately, choose **OpenCode Tasks** in the parent thread’s side-panel launcher.
- When no project matches a session directory, **Add project from …** is suggested; you can select an existing project instead. The project is created only when you import; the original folder can be non-Git. If multiple projects match equally, choose an existing project instead. If the session directory changes, refresh the list before importing.
- Search session titles or use **Hide already imported** to narrow the list. **Select all eligible** adds only visible eligible sessions; selected sessions stay selected when filters change. Pending or failed restores stay visible when hiding imported sessions, along with results from the current batch.
- Imported attachments appear as file references where possible. Inline attachment data stays in the original OpenCode session.

**Auth and health**
- `opencode auth` on this machine, then send again.
- Tools → OpenCode: binary, version, attach state, port. Reload restarts the shared service only when no OpenCode session is running. CLI below. Override the binary with `OPENCODE_BIN`.

## What is left out

Still true from V1, plus a few later cuts.

- Not the ACP guest. No migration of `acp-opencode` threads.
- OpenCode CLI updates: BB’s own footer update pill and Settings → Updates show OpenCode when a newer 2.x exists and run `opencode upgrade` on the enrolled host, even while chats run. After a successful install the server restarts to apply it when no session is busy; if one is busy the restart is skipped, Tools → OpenCode shows the pending version, and Reload applies it once no session is busy. No login or account quota from BB. No `bb opencode restart`.
- No service tiers. No thread archive.
- No automatic import of historical sessions or Tasks. No header “Open Task”. No custom Task card.
- Agent picker does not list subagents. Changing the chip does not interrupt the current turn.
- Native **iOS app** does not run plugin UI: no Agent chip, slash banner, or bubble Revert/Redo. Pick OpenCode, send as usual, long-press **Fork** or **Edit**, answer Allow/Deny on the native card, set default agent in Tools → OpenCode. The mobile PWA is the web app (compact composers use a banner above the prompt).
- OpenCode TUI/desktop, MCP/LSP settings, session share, worktrees, background Task, and keybinds stay in OpenCode.
- OpenChamber chrome is not this plugin (goals, multi-run, fusion, walkthrough, preview, relay, second transcript).
- Pinned to OpenCode `2.x`. Out-of-window servers are rejected.

## Requirements

- BB `>=0.39` / plugin SDK `>=0.4.16`; the session import workflow requires BB `>=0.52`.
- OpenCode `>=2.0.0 <3.0.0` (client pin `@opencode/client` `2.0.18`)

## Install

```sh
npm install
bb plugin install .
```

## Update

For the local-path install above:

```sh
git pull --ff-only
npm install
bb plugin build
bb plugin reload opencode
```

If you installed from a tracking Git URL instead, run `bb plugin update opencode`.

## Operator commands

```sh
bb opencode status
bb opencode version
bb opencode logs
bb opencode commands [directory]
```

## Layout

`server.ts` declares the provider. `host.ts` owns the SDK, detached process, and `thread/delta` bridge. `app.tsx` is slots + RPC only.
