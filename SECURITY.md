# Security

## Reporting a vulnerability

Please report vulnerabilities privately through [GitHub security advisories](https://github.com/marcoazzurrini/penna/security/advisories/new). Do not open a public issue. I aim to reply within a week.

## Security model

penna is a local development tool. Know these points before you use it:

- **Only allow trusted agents to execute snippets.** A separate process runs snippets with an empty application environment, a 256 MiB V8 old-space limit and a server-enforced timeout. Penna grants Node read access to evaluator code, package metadata and Lucide assets. It grants no filesystem writes or child process creation. The server validates design changes and handles disk writes and rendering. Treat the evaluator as trusted code running under your OS account. Neither [Node permissions](https://nodejs.org/docs/latest-v22.x/api/permissions.html) nor [VM contexts](https://nodejs.org/api/vm.html) provide a sandbox for malicious code. Network access is not isolated.
- **Recovery is tied to the original checkout and user.** Multi-file saves use a private record in `~/.local/state/penna/recovery/` and copies of affected files in an ignored project journal. Recovery requires the local record, matching file fingerprints and an inactive writer. Keep interrupted journals private and out of version control. Manual recovery instructions are in the README.
- **Keep the local server private.** Execution and stats require the bearer token in `.penna/.server.json`. Penna checks the Host header and rejects foreign browser origins on WebSocket connections. Local programs can access viewer operations without a token, including undo and comment delivery. Use a trusted machine and avoid exposing the port through a proxy or tunnel.
- **Design files are treated as untrusted.** They may come from pull requests or downloads. The viewer renders text as text and strips script, `<style>` elements, event handlers, and `javascript:` links from SVG. Files with values of the wrong kind are rejected when they are read, not rendered.
- **The viewer makes network requests** for Google Fonts used by a design and for any remote image URLs in it.
- **Dictation runs locally.** On first use Penna can download a checksum-verified model from GitHub. Microphone audio goes to the worktree server and its local recognition worker. Penna does not save audio files. Transcribed text becomes an editable comment. Queued pins are kept in browser storage, and sending a comment shares its text and layer context with T3 Code.
- **Performance metrics stay local.** They include operation counts, outcomes, payload sizes and timings. Persistence is opt-in with `PENNA_STATS=1`. See the README for retention and reset instructions.
