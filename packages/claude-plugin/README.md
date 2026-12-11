# turn-meter

Shows one small usage badge under the final reply of each turn in the transcript, similar in purpose to the inline TPS pills ai-turn-meter injects into Devin and Antigravity.

The badge reads, for example: `664.8k tok   24.4 tok/s   66.6% cached   13.4s ttft`

- **tok** — the turn's total tokens: input + output summed across all of the turn's model requests (each step resends the context, so this is large for agent turns by nature)
- **tok/s** — decode speed: output tokens divided by the streaming decode window (first output chunk to stream end), the same `streaming_decode` method ai-turn-meter uses for Antigravity
- **cached** — cache hit rate: cache-read tokens over total input, weighted across the turn's steps; hidden below 1%
- **ttft** — time to the first output chunk of the turn; hidden below one second

It works by hooking the `turn.step` streaming event, so live numbers are the API's own usage figures rather than estimates parsed from logs. Steps are rolled up per turn at `turn.complete` and the badge is drawn on the turn's final reply only; mid-turn working notes carry nothing.

At session start (and on every reload) the plugin also parses the session's own transcript to badge historical turns. Historical `tok/s` is approximate: the transcript records block completion times only, so the window runs from the user's message (then from the previous step's end) to each step's last block, which includes tool execution time and makes it read lower than a live measurement. Historical turns without usage data produce no badge.

No configuration is needed. Metrics are kept in session state and survive plugin reloads within the session.

## Install

`ai-turn-meter install` copies this folder to `<Claude config root>/skills/turn-meter/` for every Claude on the machine (`~/.claude` and `~/.claude-magpie-desktop`). Claude auto-loads a plugin from there in every new session, and `ai-turn-meter uninstall` removes the copies it installed. A folder that ai-turn-meter did not write is never overwritten or removed.
