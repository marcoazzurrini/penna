---
"@marcoazzurrini/penna": patch
---

The viewer shows up again in T3 Code's list of a chat's local servers. The MCP server now starts the viewer as a process of its own. T3 Code skips a server that runs in the agent's own process group, and a viewer inside the MCP process was in that group. The viewer still stops when the agent session ends.
