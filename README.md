# copilot-cost-proxy

A small stdio proxy for the Copilot CLI's Agent Client Protocol (ACP) server. It sits between an ACP client (an editor or other host) and `copilot --acp`, and adds session cost to the `usage_update` notifications the agent sends back.

The Copilot agent reports token/context usage in `usage_update` but does not include the session's cost. The proxy reads the cost from Copilot's session event log (`events.jsonl`) and attaches it to each `usage_update` as `cost: { amount, currency: "credits" }`.

Note: there is also an [open issue](https://github.com/github/copilot-cli/issues/4363) to add cost to the copilot-cli's `usage_update` notifications, which would make this proxy unnecessary.

## Requirements

- Node.js (uses ES modules and `node:` built-ins, no npm dependencies)
- The Copilot CLI installed and available on `PATH` as `copilot` (or set `COPILOT_BIN`)

## Usage

Point your ACP client at the proxy instead of at `copilot --acp`:

```
node copilot-cost-proxy.mjs [extra copilot args...]
```

The proxy starts `copilot --acp` with any extra arguments that are passed. Everything else is forwarded unchanged, so the client sees the same protocol with the added `cost` field.

Custom ACP can also be defined in editor settings, for example in Zed:

```json
{
  "agent_servers": {
    "Copilot with cost": {
      "type": "custom",
      "command": "node",
      "args": ["path/to/copilot-cost-proxy/copilot-cost-proxy.mjs"],
    },
  }
}

```

## Configuration

| Variable       | Default                      | Purpose                                                        |
| -------------- | ---------------------------- | -------------------------------------------------------------- |
| `COPILOT_BIN`  | `copilot`                    | Executable used to start the agent.                            |
| `COPILOT_HOME` | `~/.copilot`                 | Copilot home directory; session files are read from `session-state/<sessionId>/`. |

## How it works

The proxy reads newline-delimited JSON-RPC from stdin and writes to stdout. The client-to-agent and agent-to-client streams are handled separately:

1. **Client → agent** (`handleClientLine`): every line is forwarded to the agent's stdin. For `session/load`, `session/resume`, and `session/prompt`, the request id is remembered along with its `sessionId`.
2. **Agent → client** (`handleAgentLine`):
   - On a `session/update` with `sessionUpdate: "usage_update"`, the proxy saves `used` and `size` to `session-state/<sessionId>/proxy-context.json`, then adds `cost` read from the session log before forwarding.
   - When the response to a tracked request arrives, the proxy polls the session log for up to about 3 seconds (15 × 200 ms). It sends a fresh `session/update` `usage_update` whenever the cost changes. Copilot may write its final total shortly after replying, so this catches late updates.
   - Lines that are not JSON are passed through unchanged.
3. **Cost source** (`readCost`): the proxy reads `events.jsonl` incrementally, tracking a byte offset per session. It takes `totalNanoAiu / 1e9` from the most recent `session.usage_checkpoint` or `session.shutdown` event and reports it in credits.
4. **Context persistence** (`saveContext` / `sendUsage`): the saved `proxy-context.json` lets the proxy send a usage update when a chat is reopened, before the agent has produced a new one.

On Windows the agent is started through a shell (`copilot.cmd`), with each argument wrapped in double quotes.

## Output

A `usage_update` notification sent to the client looks like:

```json
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "...",
    "update": {
      "sessionUpdate": "usage_update",
      "used": 12345,
      "size": 200000,
      "cost": { "amount": 1.25, "currency": "credits" }
    }
  }
}
```

If no cost has been recorded yet, `cost` is omitted.
