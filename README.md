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
- Task / `@subagent` work is a nested card on the **parent**. Child thinking and prose stay off the parent. Open a Task child as its own thread when you choose; it is not auto-created.

**Import**
- Tools → OpenCode → Import. Lists sessions only after you open it. Running, already-imported, or missing-directory sessions are blocked. Idle Task children are pre-checked when present; otherwise parents are. Importing a parent does not pull in its children.

**Auth and health**
- `opencode auth` on this machine, then send again.
- Tools → OpenCode shows the binary, version, connection status and port. Choose **Reload OpenCode** to review the warning, then **Confirm reload** or **Cancel**. Reload disconnects every client on the host. BB blocks the restart if a session is busy, the status is unknown or the server changes during the check. Override the binary with `OPENCODE_BIN`.

## What is left out

Still true from V1, plus a few later cuts.

- Not the ACP guest. No migration of `acp-opencode` threads.
- If OpenCode stops responding, BB checks the registered process before starting a server. Concurrent callers share one startup attempt. BB leaves the process running if it cannot verify that the process has exited.
- During an active task, BB shows a warning after 15 seconds offline. It retries the connection at increasing intervals, up to 10 seconds apart. When OpenCode comes back, BB reconnects to the current port and resumes listening for events without resending your prompt. An idle bridge pauses after eight failed attempts and checks again on your next request.
- During recovery, the bridge keeps an attached Task child open and rejects another turn while that child is active. It restores a missed result only when it can match the child's input and terminal history. If evidence is missing or newer input conflicts, check the OpenCode session before continuing. A recovered Task's delegation close and child turn boundary are bridge events; BB controls parent notifications and their policy.
- **Recovery timeout (seconds)** controls how long BB waits for unresolved work. Leave it blank for unlimited waiting, enter a positive whole number for a deadline, or enter `0` to stop waiting on connection loss. OpenCode can keep running after the deadline. Check the original session, then send a new visible message to continue. BB marks both manual and scheduled retries as agent-only, so the bridge blocks both after expiry. It accepts a new message once it can verify that the task ended and the session is idle.
- BB's provider bridge does not identify an incoming turn as an automatic retry, a Workflow, an Automation, or a fresh request. The bridge checks ownership for an existing session, but cannot verify BB's scheduler, worker count, or parent notification delivery. It cannot stop a scheduler from creating a separate thread and session. The Task auto-binding handoff also matches new threads by project, so concurrent unrelated thread creation or an ambiguous spawn acknowledgement can leave ownership uncertain.
- BB keeps answers and permission decisions in memory during a disconnect. If a reply loses its acknowledgement, BB checks whether OpenCode still lists the request before retrying. Closing the bridge clears the queue. If a slash command loses its acknowledgement, check the OpenCode session before running it again. BB cannot tell which client ran a command from the session history alone.
- To update the OpenCode CLI on the enrolled host, use the footer update pill or Settings → Updates. You can install the update during a chat. To apply it to a running server, wait for all sessions to finish and choose Tools → OpenCode → Reload OpenCode. Use the same command if you need BB’s background subagent hook on a server that started without it.
- No service tiers. No thread archive.
- No auto-import. No header “Open Task”. No custom Task card.
- Agent picker does not list subagents. Changing the chip does not interrupt the current turn.
- Native **iOS app** does not run plugin UI: no Agent chip, slash banner, or bubble Revert/Redo. Pick OpenCode, send as usual, long-press **Fork** or **Edit**, answer Allow/Deny on the native card, set default agent in Tools → OpenCode. The mobile PWA is the web app (compact composers use a banner above the prompt).
- OpenCode TUI/desktop, MCP/LSP settings, session share, worktrees, background Task, and keybinds stay in OpenCode.
- OpenChamber chrome is not this plugin (goals, multi-run, fusion, walkthrough, preview, relay, second transcript).
- Pinned to OpenCode `2.x`. Out-of-window servers are rejected.

## Requirements

- BB `>=0.39` / plugin SDK `>=0.4.16`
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
