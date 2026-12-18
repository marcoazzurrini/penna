---
"@marcoazzurrini/penna": patch
---

Comments from the viewer reach the agent's chat as soon as its session starts. Before, the server learned the chat only when the agent ran `execute`, so a comment sent before the first edit failed with "No T3 Code agent has used this canvas", or went to the chat of an earlier session.
