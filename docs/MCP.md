# MCP server — agent access and monitoring

CloudGate speaks the [Model Context Protocol](https://modelcontextprotocol.io)
natively. AI agents such as [Hermes Agent](https://hermes-agent.nousresearch.com)
can monitor your tunnels and hosts, find out why something is broken and, if you
allow it, fix it. Nothing extra to install or run.

| | |
|---|---|
| Endpoint | `<your CloudGate URL>/api/mcp` |
| Transport | Streamable HTTP (stateless, JSON responses) |
| Authentication | `Authorization: Bearer cgk_…` (API key) |
| Protocol versions | `2025-11-25`, `2025-06-18`, `2025-03-26` |

## 1. Create a key

In the web UI open **API keys → Create key** and pick the scope:

- **read** — monitoring only. The write tools are not even listed.
- **admin** — monitoring plus managing hosts and restarting tunnels.

Start with `read`. Use one key per agent so you can revoke it on its own.

## 2. Connect Hermes Agent

Put the key into `~/.hermes/.env`:

```bash
CLOUDGATE_API_KEY=cgk_xxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Add the server to `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  cloudgate:
    url: "http://192.168.1.20/api/mcp"
    headers:
      Authorization: "Bearer ${CLOUDGATE_API_KEY}"
```

Check the connection, then reload inside a running session with `/reload mcp`:

```bash
hermes mcp test cloudgate
```

To limit what the agent may use beyond the key scope, filter the tools:

```yaml
    tools:
      exclude: [delete_host]
```

Other MCP clients need the same two things: the URL and the Bearer header.

## Tools

| Tool | Scope | What it does |
|---|---|---|
| `get_status` | read | Overview with a `problems` list: failing subsystems, stopped tunnels, hosts with errors |
| `list_hosts`, `get_host` | read | Published hosts, targets, state |
| `diagnose_host` | read | Origin probe, public URL check, DNS verification |
| `list_tunnels`, `get_tunnel_logs` | read | Tunnel status and daemon logs |
| `list_accounts` | read | Cloudflare accounts with zones, playit accounts |
| `get_audit_log` | read | Recent changes |
| `get_update_status` | read | Installed version, available update |
| `create_host`, `update_host` | admin | Publish or change a service |
| `set_host_enabled`, `redeploy_host` | admin | Switch a host on or off, retry a deploy |
| `delete_host` | admin | Remove a host; needs the matching hostname as confirmation |
| `restart_tunnel`, `sync_tunnel` | admin | Restart or repair a tunnel |

Backup and restore, API keys, users, provider accounts, tunnel deletion and
installing updates are **not** available over MCP.

## Monitoring

MCP is request/response: CloudGate does not push events. Have your agent call
`get_status` on a schedule with a `read` key; `status: "ok"` with an empty
`problems` list means there is nothing to report. A read key allows 120 requests
per minute, an admin key 60.

Plain uptime monitors can use the unauthenticated `GET /api/health`.

## Security notes

- An admin key lets the agent change what is reachable from the internet. Only
  hand it to an agent you trust, and prefer `https://` or your own LAN/VPN — the
  key travels in a header.
- Every successful write is recorded in the audit log as `mcp.<tool>` with the
  key id. Values of custom headers are left out.
- Tool results contain log lines and error messages that can include text from
  outside parties. Every result is followed by a note labelling it as untrusted
  data. That note cannot force an agent to obey it: if you do not want an agent
  to act at all, give it a `read` key.
- `delete_host` asks for the matching hostname. That guards against mix-ups,
  not against an agent that decides to delete. To keep deletion to yourself, use
  a `read` key or exclude the tool in your client (see above).

## Troubleshooting

| Symptom | Cause |
|---|---|
| `401 INVALID_API_KEY` | Key mistyped, revoked or expired |
| `403 PASSWORD_CHANGE_REQUIRED` | Finish the first login in the web UI |
| `403 API_KEY_REQUIRED` | A browser session token was used instead of an API key |
| `404` on `/api/mcp` | CloudGate older than 0.10.0 |
| Only read tools show up | The key has `read` scope |
