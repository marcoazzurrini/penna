---
"@marcoazzurrini/penna": patch
---

Sending comments no longer fails with "No T3 Code agent has used this canvas since it started" after the viewer's server restarts. The server stops with the agent session that started it, and it forgot which chat the comments go to. It now remembers that per project, in `~/.cache/penna`.
