# Project Shelf — agent guide

## Purpose

Project Shelf is a compact personal start page for navigating local projects and self-hosted services, suitable as a browser new-tab page. Home prioritizes search and one-click destinations; Manage contains the full project controls. The sidebar is closed by default at every screen size. It discovers project directories, runs development/build/production commands, manages the process trees it starts, and opens instances using selectable server hostnames. Services imported from bookmarks are links, not Docker-managed workloads.

Build on the existing application rather than replacing it with a demo. Display real API state; never seed fictional projects, availability indicators, or usage statistics.

## Stack and commands

- **Runtime/package manager:** Bun 1.5 (pinned by `packageManager`). Use `bun install`; commit `bun.lock` when dependencies change.
- **Backend:** Hono on Bun HTTP server, TypeScript, built-in `bun:sqlite`.
- **Frontend:** React, Vite, plain CSS, `@phosphor-icons/react`.
- **Default application port:** `4958`. Keep this stable unless the task explicitly changes it.

```sh
bun dev                 # Vite :4958; backend on loopback :4959
bun run typecheck       # `bun check` (tsc-compatible, TypeScript 7.1) across client, server, scripts, tests
bun test                # Isolated fixture-based backend tests
bun run build           # Typecheck and production Vite build
bun start               # Bun serves dist/ and /api on :4958
bun run smoke           # Black-box checks against http://127.0.0.1:4958 (pairing off)
bun run pair            # Recovery: print a pairing code (--off turns pairing off)
```

Type checking uses Bun's built-in `bun check`, which reads the same `tsconfig.json` and reports the same errors as `tsc --noEmit` in a fraction of the time. The `typescript` dev dependency stays for editors, which still use the TypeScript language service.

The smoke script accepts a different base URL: `bun scripts/smoke.ts http://127.0.0.1:4960`.

`PORT` changes the public port. In development, `API_PORT` changes the backend proxy target. `HOST` controls the production bind address; it defaults to `0.0.0.0`. `PANEL_DB_PATH` selects a different database for isolated instances.

## Code map

| Path | Responsibility |
| --- | --- |
| `shared/types.ts` | Shared project, runtime, settings, logo, and log contracts |
| `shared/bangs.ts`, `shared/data/bangs.json`, `shared/search.ts`, `server/search.ts` | Shared bang resolution and the bang catalog (served to the browser as a fingerprinted, precached asset; regenerate with `scripts/import-bangs.ts`), selectable default search providers (DuckDuckGo initially), and browser search redirects/OpenSearch discovery |
| `server/index.ts` | Server entry point, startup, signal handling |
| `server/config.ts` | Installation constants, defined once and free of import side effects: checkout root, `panelDbPath()`, default port/bind host, `DEFAULT_ROOTS`, fallback `DEFAULT_HOSTNAME` (`DEFAULT_HOSTNAMES[0]`), the trusted TLS proxy origin and the MCP's allowed hostnames |
| `server/app.ts` | Composition root and thin Hono routes (parse, validate, call a service, JSON): middleware, scan, settings, request coordination, confined static serving; calls first-run bootstrap and starts/stops the settled-preview cleanup timer |
| `server/bootstrap.ts` | First-run seeding (`bootstrapShelf`): scan the roots, import the bookmark export once (size-limited, missing file skipped), set `bootstrapComplete` |
| `server/projects.ts` | `ProjectService`, the registration use-cases both the HTTP routes and the MCP project tools call: create/edit/delete/duplicate/reorder, start/stop/restart/launch and project tunnel open/close under one per-id lock, the project tunnel target, `view`/`list` (the API projection) and the `tunnels.sync()` after access-changing edits |
| `server/store.ts` | Opens the SQLite database (`openPanelDatabase`: the one connection-pragma set, also used by `bun run pair`); owns the `projects` table, settings defaults and the `preferences` table (`Preferences`, read-only `readSettings`, also used by `DeviceAuth` and `bun run pair`), and hands out the table repositories (`tunnelStore`, `agentServerStore`). Its raw handle (`database`) is only for `DeviceAuth` in `createApp` and tests seeding legacy rows |
| `server/tunnel-store.ts`, `server/agent-server-store.ts` | Repositories, the only SQL for the `tunnels` table and for `agent_servers` + `agent_server_requests` (insert-with-request and delete-marking transactions), and the server-only stored preview row `AgentServerRecord`; `TunnelManager` and `AgentServers` contain no SQL |
| `server/processes.ts` | Process groups, lifecycle state, log buffers, shutdown (no tunnel or access knowledge) |
| `server/project-view.ts` | `projectView`: the wire `Project` from a registration, its process runtime, its tunnel and its computed access fields |
| `server/launch.ts` | Local HTTP readiness checks before project navigation |
| `server/tunnels.ts`, `server/cloudflare.ts`, `server/tunnel-connector.ts`, `server/tunnel-names.ts`, `shared/tunnels.ts`, `src/web-ui-kit/Tunnel.tsx` | Persistent Cloudflare tunnels: one remotely managed named tunnel, a stable three-word hostname per project/preview (`{name}-tunnel.taylan.tr`), DNS and Access apps through the API, SQLite state reconciled at startup, `cloudflared` as its own systemd user unit. `projectTunnelAccess` in `shared/tunnels.ts` is the one client-side effective-access rule (with the fallback for servers that predate layered access) |
| `server/tunnel-access.ts`, `server/project-owner.ts` | Layered tunnel access resolution (folder layers, Git worktree → main checkout, Settings default) and memoized worktree mapping |
| `server/scanner.ts` | Recursive discovery and command/port inference |
| `server/paths.ts`, `server/logos.ts` | Filesystem boundaries, copying, image discovery/serving |
| `server/bookmarks.ts`, `server/validation.ts` | Bookmark parsing and request validation |
| `shared/hostnames.ts`, `shared/runtime-targets.ts` | Server alias sets (`networkAliases`: built-in and Settings; `serverAliases`: plus loopback, from the one `LOOPBACK_HOSTNAMES` list the server also uses) and the pure resolver that maps a browser URL to the registered projects/agent previews serving it (`GET /api/runtime-targets`). The resolver treats loopback as the server only when the panel was reached on loopback, and requires the scheme to match |
| `server/runtime-targets.ts` | `createRuntimeTargets`: gathers the registered projects, the agent previews on the page's port, the Settings hostnames and the panel's own origins/listener port, then calls the pure `resolveRuntimeTargets` for `GET /api/runtime-targets` (the route only checks the `url` query) |
| `shared/projects.ts` | Pure project rules shared by the dashboard, `/embed.html` and the server: `projectUrl` (stored URL on its hostname override, else the port on localhost), the active-runtime rule (`isActiveStatus`/`isActive`), and the `#manage/project/<id>` deep link (`manageProjectHash`, `manageProjectHref` from the panel root for new tabs, `MANAGE_PROJECT_HASH` parsed by `src/App.tsx`). `src/web-sdk/api.ts` re-exports `projectUrl` and `isActive` |
| `shared/logs.ts` | Pure log-line parsing shared by the dashboard and `/embed.html`: project log records and agent preview journal text into one `LogEntry` shape |
| `shared/embed.ts`, `server/embed.ts` | Contract between `/embed.html` and its frame host (settings, `postMessage` parsers, URL helpers) and the `frame-ancestors` policy the server sets on `/embed.html` |
| `extension/src/content.ts`, `frame-rect.ts`, `embed-host.ts`, `bubble-hosts.ts` | Dev-server bubble host: a tiny content script frames `/embed.html?surface=bubble` in a closed shadow root, hidden until the embed reports a layout; pure geometry, message-acceptance and host-pattern helpers carry the tested logic |
| `extension/src/connection.ts`, `options.ts`, `popup.ts` | Bridge and bubble script registration (`syncBubbleScript`, re-run from newtab, popup and options because Reload drops dynamic scripts) and the server hostname list (`fetchHostnames`), per-hostname grants under **Dev server bubble**, popup framing `/embed.html?surface=popup` for the active tab |
| `shared/extension-bridge.ts`, `extension/src/bridge.ts` | Bridge contract (path of the inert `/api/extension/bridge` document and its meta marker) shared by `server/app.ts`, the auth gate's public list and the extension's isolated bridge script; the extension takes `UNPAIRED_CODE` and `AuthStatus` from `shared/auth.ts` |
| `shared/auth.ts`, `server/auth.ts`, `scripts/pair.ts` | Device pairing: contract and route table, the `DeviceAuth` store (sessions, pairing codes, `pairingRequired`), the gate middleware and `/api/auth` routes, and the `bun run pair` recovery CLI sharing the same module |
| `shared/agent-servers.ts`, `server/agent-servers.ts`, `server/agent-mcp.ts`, `server/t3-threads.ts` | The wire `AgentServer` DTO (declared field by field, independent of storage) and `agentServerView`, the one row-to-DTO mapping every HTTP/MCP response uses; agent preview units and the non-overlapping settled-thread cleanup timer (`startSettledCleanup`), MCP tools (project tools take the `ProjectService`), and read-only T3 Code thread ownership/auto-removal |
| `embed.html`, `src/embed/**` | The framed controls page (`/embed.html?surface=bubble\|popup&url=<origin>`): bubble, per-runtime Controls/Logs panel, settings popover, popup runtime list. Talks to its host only through `shared/embed.ts`; `model.ts` holds the pure frame state and log view helpers (clear marks, filtering) |
| `src/web-sdk/` | The browser SDK shared by the dashboard, the extension new tab and `/embed.html`: `api.ts` (API client: transport, `errorMessage`, pairing errors, the `shared/projects.ts` re-exports), `platform.ts` (the transport/asset hooks the extension configures), `clipboard.ts` (`copyText`, `copyWhenReady`, which work on plain-HTTP addresses), and `tunnel-actions.ts` (`launchAndOpenTunnel`: start or reuse development unless production is serving, then open the project tunnel; used by Home and the embed Controls). No React and no dashboard display copy |
| `src/web-ui-kit/` | The UI kit shared with `/embed.html`: `components.tsx` (reusable primitives), `Tunnel.tsx` (tunnel switch, access line, stale notice and their action hook), `service-icons.ts`, and `styles.css` (the visual system). `/embed.html` (`src/embed/**`) imports from `src/` only through `web-sdk/` and `web-ui-kit/` |
| `src/project-labels.ts`, `src/project-links.tsx` | Dashboard-only display labels (`urlLabel`, `sourceLabel`) and project link widgets (`ProjectLink`, `OpenLink`, `HostnameSelect`, `OpenProject`) that read the connection context; kept out of the kit folders |
| `src/index.tsx` | Dashboard entry for the extension new-tab page: `mountShelfApp(root, platform)` configures `src/web-sdk/platform.ts` and renders the same tree as `src/main.tsx`; importing it loads `src/web-ui-kit/styles.css`. `extension/src/newtab.tsx` imports the dashboard only through it |
| `src/App.tsx` | Dashboard shell: hash routing, navigation drawer, topbar, banners, dialogs, and the Manage filter/layout state (composition only) |
| `src/ManageView.tsx` | The Manage screen: page heading, collection tabs, toolbar, source/sort filters, the sortable project card grid (`ProjectCard`), empty states and footer; state lives in the shell and arrives as props |
| `src/useShelfData.ts`, `src/shelf-filter.ts` | Project/settings polling with offline snapshot; pure Manage collection filtering, counts and sources, and Home grouping (`launcherGroups`) with the word-AND matcher (`matchesWords`) Home and Agent previews share (Manage keeps its whole-query substring rule) |
| `src/useProjectActions.ts`, `src/reorder.ts` | Launch-then-open (same tab or pop-up placeholder, aborted on unmount), edits, run commands, scans, and shelf-order saving with refresh rollback; the pure drag `reorderPlan` shared by Home and Manage |
| `src/Launcher.tsx`, `src/launcher.css` | Compact Home destinations, grouping, keyboard search, new-tab layout |
| `src/*Dialog.tsx`, `src/DetailsSheet.tsx` | Add/settings flows and project management |
| `tests/` | Bun tests using disposable directories and processes |
| `scripts/smoke.ts` | End-to-end API checks with cleanup |
| `deploy/project-shelf.service` | User systemd service for this checkout |
| `.tnil/` | Architecture analysis config for tnil: the module partition (`modules.yml`) and the derived rule registry (`registry.yml`); see `.tnil/README.md` |

`IMPLEMENTATION.md` describes the original API contract; `shared/types.ts` and the implementation are authoritative. Update relevant documentation when behavior changes.

## Local environment and data

The configured discovery roots initially are:

- `/home/taytay/.t3/projects` — may not exist; handle this as a scan result, not a fatal error.
- `/home/taytay/.t3-nightly/projects`
- `/home/taytay/workspace`

Server hostnames are `beelinkk` (the default), `192.168.1.50`, `beelinkk.tail750ac6.ts.net`, and `100.119.176.63`. Settings and per-entry overrides are editable. Direct-server entries use the preferred hostname; dedicated reverse-proxy subdomains and other machines preserve their original hostnames. Frontend API requests must remain same-origin and work through all four addresses.

Runtime state lives in ignored `data/panel.sqlite`; the initial bookmark export is ignored `data/bookmarks.html`. Do not commit databases, bookmark exports, logs, secrets, or generated `dist/` assets. Preserve existing user registrations and edits across migrations. Never reset the live database to fix a development issue; use an isolated database instead.

The checked-in systemd unit uses absolute paths for this machine, including Bun, Node, and pnpm. Keep these paths and the README consistent when changing deployment. After a production update, restart `project-shelf`; its `ExecStartPre` builds before every start/restart and blocks startup on build failure. Restarting the panel also stops its managed project processes.

## Backend invariants

- Keep the API shapes aligned with `shared/types.ts`. Return actionable JSON errors with appropriate HTTP status codes.
- Validate incoming fields and retain the same-origin checks for mutations. Use parameterized SQLite queries.
- Discovery reads manifests/configuration; it must **not execute project code**, install dependencies, or start workloads. Skip dependency, cache, generated, Git, and symlink directories. Repeat scans must not overwrite user-edited entries.
- Start commands only on an explicit start request. Development, build-only, and build-then-production are distinct operations. A failed build must prevent the production command from running.
- Each managed command has an isolated process group. Stop, deletion, and server shutdown must clean up descendants, with bounded graceful termination and escalation. Do not kill processes merely because they occupy a port.
- Do not leak the panel's own `PORT`, `API_PORT`, or database configuration into managed projects. Honor each project's configured port and run mode. Explicit command-level environment assignments must still work.
- Cloudflare tunnels are persistent and only the user closes them: process exit, Stop, restart, panel shutdown and reboots leave them open (an explicit close or deleting the registration removes one; an agent preview with an open tunnel is skipped by settled-thread removal and refused for MCP `delete`). They are only opened on an explicit request: the UI switch, or the agent MCP tools `tunnel_open`/`tunnel_close` and `project_tunnel_open`/`project_tunnel_close` (bearer auth, no pairing), which an agent calls when the user asks. The MCP tools call the same `AgentServers.openTunnel`/`closeTunnel` and `ProjectService.openTunnel`/`closeTunnel` as the routes; never add a second open path. The panel owns one named tunnel from `~/.config/project-shelf/cloudflare.json` (absent: 503; isolated `PANEL_DB_PATH` instances need an explicit `PANEL_CLOUDFLARE_CONFIG`). Each key keeps its three-word name in the `tunnels` table for as long as its registration exists; reconcile at startup restores routes, DNS, access and the connector, and removes tunnels whose target is gone. Never touch DNS records, Access apps or tunnels the panel did not create. Open order is Access app, routes, DNS; close order is DNS, routes, Access app. A newly created Access app is not enforced for several seconds, so its route answers `http_status:503` until a probe (DoH + direct edge TLS) sees the Access login redirect (open waits up to 2 minutes, then the panel keeps checking every 20 seconds for 5 more minutes in the background). Access is layered (`server/tunnel-access.ts`): each project's `tunnelAccessMode` is `inherit`, `custom` (its own validated emails or `*@domain`), or `public`. Entries registered at the same directory form one layer (custom lists combine; custom beats public). A project on `inherit` or an agent preview takes the deepest layer at or above its directory that sets something, then (inside a linked Git worktree, `server/project-owner.ts`) the same walk from the main checkout, then the Settings default `tunnelAllowedEmails`; `public` stops inheritance below it. A non-empty effective list becomes the hostname's Cloudflare Access application (a combined list over 50 rules refuses to open); empty means no app (public). Effective access is computed into every Project response (`projectView` in `server/project-view.ts`, called through `ProjectService.view` in `server/projects.ts`) and agent preview view, never stored. Mutations that can change access (project create/edit/delete, scan, Settings) call `tunnels.sync()`, which applies it to open tunnels in place; a failed update stays on the tunnel as `error` and POST tunnel retries it.
- Restart (`POST /api/projects/:id/restart`, `POST /api/agent-servers/:id/restart`) takes the same lock as start/stop, validates what start would reject before stopping anything, waits for the old process group to be gone, and then starts. Open tunnels stay open through restarts. An agent preview can also be stopped while keeping its registration (`POST /api/agent-servers/:id/stop`, MCP `stop`): it persists `stoppedAt` in the record JSON so it stays reported as stopped by request until `restart` clears it; nothing (startup, `add` retries, the thread check) starts it again, and settled-thread removal still applies. Project restart without a `mode` keeps `prod` for a running or failed production run and otherwise uses `dev`.
- `/embed.html` is the only page meant to be framed, and a page may only ever frame controls for its own origin. The server sets `frame-ancestors` per request from `surface` and `url`, parsed by the same `readEmbedParams` the page uses: the bubble gets `'self'` plus exactly the `url` origin, and only if that is a server alias on any port or a registered project's address (loopback names only when the request is on a loopback host); the popup, or no surface, gets `'self'` and `chrome-extension:`. The page checks `location.ancestorOrigins` too (bubble parent must equal the `url` origin, popup parent must be an extension) and otherwise renders nothing with layout `hidden`; without `ancestorOrigins` (Firefox) the header is the only guard. It stays `no-cache`. Never loosen `validateMutationOrigin` or add CORS for it: the framed page is panel-origin, so its API calls are same-origin. Other pages carry no framing header.
- Device pairing (`server/auth.ts`) is off until the first browser pairs (`pairingRequired` preference); while off nothing changes. Once on, the gate (after `validateMutationOrigin`, which still applies to auth routes) refuses every request without a valid `shelf_session` cookie with 401 `{error, code:'unpaired'}`. Public: `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/pair`, `GET /api/extension/bridge`, `/mcp` (keeps its own bearer auth), `/search` and `/opensearch.xml` (they expose only the default search engine), and every static frontend file including `/embed.html`. No loopback exemption (the Vite proxy and TLS proxies arrive from loopback) and no bearer alternative or CORS. Store only SHA-256 hashes of session tokens and codes. Cookie: `HttpOnly; SameSite=Lax; Path=/; Max-Age` 400 days, `Secure` only for https request URLs. Cookies are per hostname, so a browser pairs once per panel address. The last session cannot be revoked (409); `DELETE /api/auth/sessions` turns pairing off. Recovery: `bun run pair` prints a code for the same database (works while the server runs), `bun run pair --off` turns pairing off. Smoke checks need an instance with pairing off.
- Bound retained log output and preserve stdout/stderr distinction. Runtime status must reflect actual managed process state, not URL reachability.
- Registration deletion removes a database entry, **never project files**. File duplication must not overwrite an existing destination; omit dependencies, Git history, and generated/cache folders.
- Enforce filesystem containment and symlink boundaries for logos and static files. A supplied image path must not expose arbitrary host files.
- Hostname switching changes the hostname only, preserving URL protocol, port, path, query, and fragment. Store original imported URLs intact. Apply the preferred hostname to recognized direct-server aliases only; preserve Tailscale subdomains used by reverse proxies.

## Frontend conventions

Keep the warm, quiet workspace aesthetic: off-white surfaces, charcoal text, fine borders, restrained pastel monograms, serif page headings, and compact sans-serif controls. Home should remain a fast, condensed navigation surface, not a management-card grid or a marketing page. Use existing CSS variables and component patterns. Avoid gradients, prominent shadows, decorative marketing sections, and new UI frameworks.

Root/empty hash is Home; `#manage` and `#manage/running`, `#manage/favorites`, `#manage/services` are management routes, and `#manage/project/<id>` opens that project's details over All projects (closing the sheet returns the hash to `#manage`). Preserve browser back/forward behavior. Home uses same-tab destination links, `/` to focus search, and Enter to open the first result. Project navigation starts or reuses development, waits for local HTTP readiness, then opens the preferred URL; services remain native direct links. Ctrl/Cmd-click and middle-click preserve new-tab project opening. Manage/details Open uses the same launch flow in a new tab. Projects without a configured URL stay in Manage. The navigation drawer must be unmounted when closed and trap/restore focus when opened/dismissed.

Use the existing API client rather than scattering fetch calls. Keep operation-specific busy states, recoverable errors, and meaningful empty states. Polling must clean up on unmount and must not overwrite unsaved form drafts. Buttons and links must perform their named action; do not add placeholder controls.

Preserve keyboard access, dialog focus management/Escape behavior, visible focus indicators, accessible names, and reduced-motion support. Check the dashboard and sheets at desktop and approximately 390px mobile widths. No horizontal page overflow.

## Extension delivery

Whenever the browser extension is updated—including changes to shared frontend code bundled into it—build it with `bun run extension:build`. Do not upload extension builds to Nextcloud or require a ZIP/share link. Deliver the complete built `extension/dist/` contents via SCP; do not include source files, dependencies, databases, logs, or secrets.

Every extension-update handoff must include the exact SCP commands for the user to run on the computer running their browser, targeting the same permanent folder under `~/Documents`:

```sh
mkdir -p "$HOME/Documents/ProjectShelf"
scp -r taytay@beelinkk:/home/taytay/.t3-nightly/projects/dev-server-panel/extension/dist/. "$HOME/Documents/ProjectShelf/"
```

Use the actual built source path if the checkout moves. SSH access to `taytay@beelinkk` is required; a reachable server alias such as `beelinkk.tail750ac6.ts.net` may be substituted. The source's `/.` copies contents into the existing destination rather than nesting another `dist` folder. Keep `manifest.json` directly inside `~/Documents/ProjectShelf`.

Tell the user to **Load unpacked** from `~/Documents/ProjectShelf` only for the first install. For subsequent updates, rerun the same SCP commands, click **Reload ⟳** on the existing extension card in `chrome://extensions` or `brave://extensions`, and open a fresh tab. Do not tell them to remove/reinstall the extension or change its folder; reloading in place preserves extension-local settings, saved layout, and caches. A local build path alone is not sufficient delivery. If the build fails, report the concrete blocker; do not claim a successful build or transfer that was not verified.

## Verification

For backend behavior changes, run the relevant fixture tests and `bun run typecheck`. For integrated changes, also build and run the smoke checks against an isolated or local instance. Extend tests for consequential failures such as orphaned processes, failed builds, traversal, copy collisions, or lost persistence; avoid tests that merely mirror markup or trivial implementation details.

Tests must use temporary fixtures under `/tmp/opencode`, isolated databases, and disposable commands. Do not start, build, stop, copy, or delete real user projects as test fixtures. Always clean up test registrations and child processes.

For visible UI changes, open the running application in a real browser, check the affected interaction, inspect desktop/mobile rendering, and capture the final result. Follow any applicable screenshot-sharing skill. A successful TypeScript build alone does not verify UI behavior.

Before handing work back, report the application URL, checks actually run, and any remaining concrete blocker. Do not claim an app or test passed based only on code inspection.

## Parallel work

When delegation is requested, agree on `shared/types.ts` and route shapes first, then assign non-overlapping files. A useful split is backend (`server/`, backend tests), frontend (`src/`), and integration/configuration. Do not launch competing implementations or let agents overwrite one another's work. Respect the user's requested model and reasoning level when available.
