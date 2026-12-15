---
name: project-shelf-agent-servers
description: Required workflow for background development previews on beelinkk. Start retained preview servers through Project Shelf MCP, never unmanaged background launches.
---

# Agent development previews

Agents **MUST use this MCP** whenever starting a background development server or web preview for a user on beelinkk, including worktrees. Do not use `nohup`, detached shell jobs, ad-hoc `systemd-run`, or an unmanaged background tool launch for this workflow. Existing Project Shelf registered projects retain their normal lifecycle; this skill covers agent-created previews.

## Local connection (no CLI)

- Streamable HTTP MCP endpoint: `http://127.0.0.1:4958/mcp` on beelinkk. Remote trusted clients may use `http://beelinkk:4958/mcp`; use a trusted LAN/Tailscale or TLS proxy, since bearer tokens over ordinary HTTP are not encrypted.
- Persisted local credential: `/home/taytay/.t3-nightly/projects/dev-server-panel/data/panel.sqlite.mcp.json`, field `bearerToken`. It is created automatically, mode `0600`, ignored by Git. Read it locally; never print it in chat, logs, committed files, or screenshots.
- Configure your MCP client's HTTP transport with header `Authorization: Bearer <locally-read bearerToken>`. Configure secrets in an ignored local configuration or client-supported environment interpolation, not source control. Do not send a browser cross-origin `Origin` header. Host must be a configured panel hostname or loopback.
- For **OpenCode V2**, merge this into the relevant project `opencode.jsonc` without replacing unrelated settings (or configure it yourself globally if you explicitly want every project). This is a remote HTTP MCP server, **not** a local command, and OAuth must be disabled:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "project-shelf": {
        "type": "remote",
        "url": "http://127.0.0.1:4958/mcp",
        "oauth": false,
        "headers": { "Authorization": "Bearer {env:PROJECT_SHELF_MCP_TOKEN}" }
      }
    }
  }
}
```

Load the secret into the environment of the process actually hosting the MCP client. For a locally launched client on beelinkk, this shell setup captures the JSON field without showing the token or placing it in shell history; keep tracing disabled:

```sh
set +x
export PROJECT_SHELF_MCP_TOKEN="$(bun -e 'const c = await Bun.file("/home/taytay/.t3-nightly/projects/dev-server-panel/data/panel.sqlite.mcp.json").json(); process.stdout.write(c.bearerToken)')"
```

Start the client from that environment. A pre-existing shared OpenCode service does **not** inherit new terminal environment variables: supply the same secret through that service's existing environment/secret configuration and reconnect the MCP. Do not modify or restart unrelated global services automatically. Use OpenCode's `/mcps` interface to confirm `project-shelf` is connected and that `add`, `restart`, `stop`, `delete`, `tunnel_open`, `tunnel_close`, `projects_list`, `project_run`, `project_logs`, `project_tunnel_open`, and `project_tunnel_close` are available. Other MCP clients should use their documented HTTP server/header configuration with the same credential. No Project Shelf CLI is installed or required.

The endpoint is stateless: each request gets an independent MCP server/transport. No accounts, OAuth, or CLI is required. A `401` means the configured bearer credential is missing/wrong; a `403` means Host/Origin is not allowed.

## Registered projects

- Call **`projects_list`** with `{}` to read registered projects and service links, including hidden entries, saved commands, URLs, and actual runtime state. Returns `{ "projects": [...] }` without scanning or launching anything.
- Call **`project_run`** with `{ "id": "<project ID>", "mode": "dev" }` to run a registered project's saved command. `mode` defaults to `dev`; `build` runs only the build command; `prod` builds first if configured and starts production only after a successful build. Returns `{ "project": {...} }` immediately; it does not wait for HTTP readiness or build completion. Services and already-active projects are rejected. Stop active runs in Project Shelf before rerunning.
- Call **`project_logs`** with `{ "id": "<project ID>" }` to read `{ "logs": [...] }` with line IDs, timestamps, and stdout/stderr/system streams. Poll this and `projects_list` for progress or failures. Logs default to the last 500 lines (4000 characters per line) and are empty before the first run.
- Use the registration ID from `projects_list`, not an agent-preview ID. Registered projects use their configured ports and stop on panel shutdown; their logs are in memory and clear on restart. Use `add` below for independently retained worktree previews.

## Start or reuse

Call MCP tool **`add`** with `name`, absolute `cwd`, foreground `command`, and your T3 Code `threadId`. Use the **actual worktree directory**, not the main checkout.

`threadId` is **required**: it is the `T3CODE_THREAD_ID` environment variable of your own shell. Read it with `printenv T3CODE_THREAD_ID` and pass the exact value; never guess it or reuse another thread's ID. A subagent passes its own ID; the preview then belongs to the top-level thread it works for. If the variable is empty, you are not running inside T3 Code on beelinkk: ask the user instead of inventing one. Include a unique `idempotencyKey` for the intended preview and retain it for retries. Reusing a key with different inputs is rejected; identical inputs without a key also deduplicate. A deleted request cannot be resurrected by a delayed retry: use a new key for an intentionally new run.

```json
{
  "name": "My feature preview",
  "cwd": "/absolute/path/to/the/worktree",
  "command": "./node_modules/.bin/vite --port {port} --strictPort --host 0.0.0.0",
  "threadId": "<output of printenv T3CODE_THREAD_ID>",
  "idempotencyKey": "feature-unique-run-1"
}
```

**PORT caveat:** the panel chooses a free random port from `5000–5999`, sets `PORT`, and replaces explicit `{port}` placeholders. Some tools (notably Vite) ignore `PORT`. Use `bunx vite --port {port} --strictPort --host 0.0.0.0` or the equivalent installed Vite command. The panel never blindly appends flags. Bind to `0.0.0.0` for user reachability and do not override the assigned port or enable automatic port fallback. Do not put secrets in `command` (it is shown in the panel). The child gets only a minimal allowlisted environment, not panel credentials or API keys; load any needed project-specific development configuration deliberately.

The result includes stable `id`, `machineId`, machine name, diagnostic-only `pid`, assigned `port`, preferred-hostname `url`, actual runtime `status`, separate `ready`, and `logsUrl`. The “Original hostname” preference uses the persisted local machine hostname when the preference is empty. A running process is not necessarily ready. Readiness requires HTTP and ownership of the IPv4 wildcard listener (`0.0.0.0`); an IPv6-only listener cannot certify the IPv4 HTTP probe. If not ready, inspect logs, fix configuration, and explicitly delete/recreate with a new key if needed. Never kill a port occupant. PID is diagnostic only and cannot be registered or used as an ownership token.

## Inspect and retain

- MCP resource `shelf://agent-servers` lists current records and statuses.
- MCP resource `shelf://agent-servers/<id>/logs` reads recent journal logs (last 150 lines, at most 64 KiB). Same-origin UI uses `/api/agent-servers` and `/api/agent-servers/<id>/logs`.
- Home displays Agent Servers **beneath Projects in the same column**, including the browser extension. Each row links to its owning T3 thread. Open visits the preferred URL; Details and logs exposes command, worktree, PID, status, and output; Stop stops the run but keeps it listed (Start runs it again); Remove, after a confirmation, stops it, closes its tunnel, and deletes it.
- **Leave the server running for manual user verification. Return the reachable URL to the user.** It stays until deleted or until its top-level T3 thread is settled, archived, or deleted: a check every 10 minutes then stops and fully removes it. You do not need to clean up previews when you finish; settling the thread does it. Unknown or unreadable thread state never removes a preview. Panel restart does not stop these independent user-systemd units. Machine reboot does stop them; persistent records remain inspectable and can be removed. No remote execution is implemented.

## Public links (Cloudflare tunnels)

When the user asks for a tunnel, a public link, a shareable URL, or access from outside the LAN/Tailscale, call MCP tool **`tunnel_open`** with `{ "id": "<preview ID>" }` on the preview and give the user the returned `url`.

- **Never** run `cloudflared`, `ngrok`, `localtunnel`, `bore`, `tailscale funnel`, `ssh -R` or any other tunnel, neither inside the preview `command` nor in your shell. Project Shelf owns the only tunnel; a tunnel you start yourself is invisible to it, never closed, and bypasses its access rules. If `tunnel_open` fails, report the error to the user instead of falling back to your own tunnel.
- The preview must be **ready** first (`ready: true` from `add`/`restart` or `shelf://agent-servers`); a stopped or unready preview is refused. The call resolves once the link works, which can take up to a minute for a new link or a newly protected one; it is not instant.
- Result: `{ "url": "https://<three-words>-tunnel.taylan.tr", "tunnel": { "status": "running", "url", "startedAt", "allowedEmails": [...], "port" }, "server": { ...preview record, "tunnel": {...} } }`.
- Access is decided by Project Shelf, not by you: the layered tunnel access of the preview's folder (or its main checkout, for a worktree), else the Settings default. A non-empty `allowedEmails` means visitors must sign in with a one-time PIN sent to an allowed address; empty means anyone with the link. Tell the user which applies. Never try to change access through the tunnel tools; the user sets it in Project Shelf.
- Calling `tunnel_open` again on an open tunnel returns the same tunnel (and re-applies current access). The open tunnel also appears as `tunnel` in `shelf://agent-servers` and in every `add`, `restart` and `stop` result (`null` when closed).

**URL lifetime:**

- The URL is **stable** for the preview: it survives `restart`, `stop`, crashes, panel restarts and reboots. While the preview is stopped or down, the link shows Cloudflare's error page and works again once the preview runs.
- `tunnel_close` (`{ "id": "<preview ID>" }`, returns `{ "ok": true, "server": {...} }`) removes the link at once but keeps the name reserved: **reopening gives the same URL**. Only close a tunnel when the user asks; tunnels are the user's, and `stop`/`restart` never close them.
- An open tunnel blocks removal: `delete` refuses the preview (409) and settled-thread cleanup skips it. Only if the user asked you to remove the preview, call `tunnel_close` first, then `delete`. The user's Remove in Project Shelf closes the tunnel and deletes the preview in one step. Once a preview is deleted its name is released and a new preview gets a different URL.

Registered projects work the same way through **`project_tunnel_open`** / **`project_tunnel_close`** with `{ "id": "<project ID from projects_list>" }`, returning `{ "url", "tunnel", "project" }` and `{ "project" }`. The project's development or production command must be running (`project_run`, then wait until it answers) and it needs a configured port. Use them only when the user asks for a tunnel to a registered project; for your own previews use `tunnel_open`.

## Restart

Call MCP tool **`restart`** with `{ "id": "<server-generated ID>" }` when a preview must pick up configuration or dependency changes, crashed, was stopped with `stop` (by you or the user), or stopped after a machine reboot. It stops the entire owned control group if it runs, then reruns the **same** `command` in the same `cwd` on the same port, keeping the ID and URL. It returns the same shape as `add`, with a new diagnostic `pid`. Check `ready` and logs as after `add`. An open tunnel stays open with the same URL.

- If the old run cannot be stopped, nothing new is started; retry or inspect logs.
- If another program took the port while the preview was down, the preview stays stopped with a `Restart blocked` diagnostic. Never kill the occupant: delete the preview and `add` a new one with a new `idempotencyKey`.
- To change the command or worktree, delete and add instead. Prefer restart over delete/add when only the running process needs refreshing, so the user's URL stays valid.

## Stop and delete

To stop a preview but keep it (same ID, port and URL), call MCP tool **`stop`** with `{ "id": "<server-generated ID>" }`. It stops the entire owned control group and reports `status: "stopped"` with the diagnostic `Stopped by request; start it to run again`. Nothing restarts it automatically, including panel restarts and `add` retries with the same inputs; call `restart` to run it again. A failed stop changes nothing. Repeated stop is safe. A stopped preview is still removed when its thread is settled. An open tunnel stays open. Do not restart a preview the user stopped unless asked.

When the user requests cleanup or a preview is intentionally retired, call MCP tool **`delete`** with `{ "id": "<server-generated ID>" }`. It stops the entire owned systemd control group and only then removes registration. A failed stop keeps the row visible for recovery; retry rather than hiding it. Repeated delete is safe. A preview with an open tunnel is refused; see Public links above. Do not target arbitrary PIDs or systemd units.

## Installation

Repository source: `/home/taytay/.t3-nightly/projects/dev-server-panel/skills/project-shelf-agent-servers/SKILL.md`.
Installed symlink: `/home/taytay/.agents/skills/project-shelf-agent-servers` → the repository skill directory. No global MCP configuration is modified automatically.
