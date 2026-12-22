<img src="src/client/favicon.svg" width="56" height="56" alt="">

# penna

An agent-first design canvas that lives in your repo, like Storybook does.

- Designs live in `.penna/` at your project root, one JSON file per page, so they diff and merge in git.
- Agents edit them through one tool, `execute`, that runs a JavaScript snippet. One call can build a whole screen.
- Designs render as real HTML and CSS (flexbox, grid, Tailwind v4, Google Fonts, Lucide icons), so agents use what they already know.
- A component on any page can be used on every page, so a design-system page feeds all your screens.
- Motion is designed in the same screens, as real CSS: states, transitions, and keyframes. Agents see it as a filmstrip, and you play it in the viewer.
- `penna` opens a light, view-only canvas on localhost: pan, zoom, pages, layers, and live updates while the agent works.

## Quick start

Requires Node 22.18 or later. Screenshots use your installed Google Chrome.

```sh
npm i -g @marcoazzurrini/penna                        # installs the penna command
cd your-project
penna init                                            # creates .penna/
claude mcp add --scope project penna -- penna mcp     # gives Claude Code the tools; commit .mcp.json
penna --open                                          # opens the viewer
```

A global install starts in a fraction of a second. `npx -y @marcoazzurrini/penna mcp` also works, but npx checks the registry each time it starts.

Other MCP clients can run `penna mcp` from the project folder over stdio. Agents without MCP can start with `penna exec 'Print(State(), Tree(page, 0))'`.

## Worktrees and ports

Every folder with its own `.penna/`, such as each git worktree of a repo, gets its own server and viewer.

- The port comes from the folder path, in the range 6100–6999, so a worktree keeps the same URL across restarts. `--port N` overrides it.
- `penna url` prints this folder's URL and starts the viewer in the background if needed. `penna ls` lists the viewers of every worktree.
- The viewer's title shows the repo and branch, such as `penna · app · feat/login`.
- Agents call the `status` MCP tool for the URL, and every `execute` result ends with it. The MCP starts the viewer when the session starts, so the first call is fast.
- The `.penna/` search stops at the git root, so a worktree nested inside another checkout never edits that checkout's designs.
- A second session in the same folder reuses the running server, found through `.penna/.server.json`.

## Viewer

- Drag or scroll to pan. Pinch, or Cmd/Ctrl + scroll, to zoom.
- Click to select a node. The agent can read it with `Selection()`. Esc selects the parent.
- Shift+1 fits everything. Shift+2 zooms to the selection.
- Cmd/Ctrl+Z undoes the agent's last change. Shift+Cmd/Ctrl+Z redoes it.
- "Follow agent" jumps to the page the agent is editing.
- Preview, above each screen on the right, opens that screen as a web page in a new tab. The screen fills the window, so breakpoints respond to its width, triggers run, and the page updates while the agent works.
- Comment (C) lets you click a layer or draw a rectangle around several. Write a note and press **Enter** or **Send** to send just that comment to the last editing agent in T3 Code. Shift+Enter adds a line break.
- Choose **Add** to keep a numbered pin for later, or **Save** when editing one. Send the batch from the toolbar. If delivery fails, the pins stay available. Check the chat before retrying an uncertain delivery. Outside T3 Code, use **Copy** and paste into chat.
- Play (P) makes the design interactive: a click runs the node's triggers instead of selecting it. R replays. Esc, or Play again, puts everything back.

### Dictating a comment

Click the microphone in the comment box, allow microphone access, then click Stop. Recording stops automatically after 60 seconds. Review and edit the transcript before sending it. Dictation never sends a comment or edits your design.

The first transcription downloads about 465 MB from the sherpa-onnx GitHub releases. Penna verifies the archive checksum and caches the Parakeet TDT 0.6B v3 int8 model under `~/.cache/penna/`. Audio is processed locally by a worker that unloads after ten idle minutes. No API key is needed. Dictation requires the optional `sherpa-onnx-node` package and a browser with microphone recording support. For an offline install, set `PENNA_SPEECH_MODEL` to an extracted model directory before starting the server.

## Motion

Animations live in the screens they belong to, and they are plain CSS, so what you review is what ships.

- A node has a `state`, such as `closed`. CSS styles each state (`data-[state=open]:opacity-100`), and a `transition` animates the change.
- A node has triggers, such as `on: {click: {target: "Dialog", state: "open"}}`. They run in Play mode and never change the design files.
- Keyframes for loops and entrances are project-wide, like variables. Durations and easings are variables too, and `Spring()` gives a spring as a CSS `linear()` easing.
- An agent cannot watch an animation, so `Filmstrip` shows it one: the browser pauses every animation and moves each to an exact moment, then returns the frames side by side with the computed values. The same design always gives the same frames.

## Agent API

See [skill/SKILL.md](skill/SKILL.md), an [Agent Skill](https://agentskills.io). Agents read it through the `read_skill` MCP tool, or with `penna skill`.

## How it works

- `penna dev` runs a small Node server, one per project folder. It owns the documents, writes `.penna/*.json`, and pushes changes to the viewer over a WebSocket.
- Snippets share unchanged screens and copy a screen when editing it. One writer serializes edits, checks for conflicts and saves the affected files. A rejected snippet can be corrected with small find/replace edits.
- Each worktree server starts a separate evaluator on the first snippet. It reuses that process and sends only changed screens on subsequent edits. The server owns the files and browser. It can stop a stuck evaluator even after an `await`, discard the pending edit and start a fresh process for the next call. A process restart clears snippet globals across sessions.
- Screenshots, checks and motion reports run against a snapshot after the writer is released. If verification fails after a commit, retry only the verification. See the [agent guide](skill/SKILL.md) for revisions and safe retries.
- A file that is not a valid design, such as one with git conflict markers, is never overwritten or deleted. The viewer and every `execute` result say what is wrong with it until it is fixed.
- Filmstrips draw the screen once per frame, then pause and seek each copy's animations through the Web Animations API. Hover, press and focus are forced through the DevTools protocol.
- Screenshots and layout checks use a headless Chrome (via `playwright-core`) that runs the same renderer as the viewer.
- The viewer moves the whole canvas with one CSS transform, skips off-screen screens with `content-visibility`, and only re-renders screens whose JSON changed.

### Interrupted saves

Penna checks the affected files against their previous contents before replacing them. Multi-file saves stage both versions in a temporary journal and record the file paths and checksums under `~/.local/state/penna/recovery/`. The server marks the transaction committed only after all replacements succeed.

On restart, Penna automatically rolls back unfinished saves and keeps committed ones. It verifies all target versions and required backups before writing. A missing local record, unexpected edit, damaged backup or ambiguous journal stops automatic recovery. If another Penna process is still saving, let it finish.

If review is required, stop Penna, back up `.penna/`, and compare the journal's `before/` and `after/` copies with the current files. Resolve the differences, move the `.penna/.penna-save-*` directory outside the project, then restart. Avoid concurrent external writers. Recovery covers process interruption. A power loss or a change between the last check and replacement can still cause data loss.

## Local observability

Run `penna stats` in the worktree while its server is running. The JSON includes API operation counts, evaluator starts, timeouts and failures, save outcomes, automatic recoveries, verification failures, comment and dictation counts, and estimated WebSocket payload bytes. Timing histograms show sample counts and approximate p50 and p95 upper bounds in milliseconds for queueing, evaluation, commit, publication, verification, total execution and dictation. Publication happens inside commit, so these times overlap.

Counters live in memory by default. Start the server with `PENNA_STATS=1 penna dev` to save a snapshot per worktree under `~/.cache/penna/stats/` after activity and at shutdown. The window resets on use after seven days. Inactive files can remain on disk. Run `penna stats --reset` to clear the running server's counters. Metrics stay local and exclude snippets, design contents, comments, recordings and transcripts.

## Security

Only connect agents you would trust with a shell. See [SECURITY.md](SECURITY.md) for evaluator limits, local access and network behavior.

## Development

```sh
npm install
npm run build        # client bundle and CLI
npm test             # node:test suite
npm run dev          # run the CLI from source (node src/cli.ts dev)
npm link             # use your local build as `penna` everywhere
```

## Releasing

Releases use [Changesets](https://github.com/changesets/changesets) and npm trusted publishing.

1. Add a changeset to each pull request: `npx changeset`.
2. When it merges, the Release workflow opens a "chore: version packages" pull request with the version bump and `CHANGELOG.md`.
3. Merging that pull request publishes to npm with provenance.

## License

[MIT](LICENSE)
