# <img src="client/public/favicon.svg" width="28" height="28" alt="Microverse" align="top"> Microverse

> Deploy and manage your micro applications with ease

**Languages:** [English](README.md) | [中文](README.zh-CN.md)

A web-based platform for deploying and managing micro applications. Create, upload, and deploy multiple small web applications with different runtime environments (npm, http-server, nginx) through a single web interface — so the long tail of one-off static sites and tiny Node services has one home instead of a dozen half-forgotten ports.

## Features

- 📁 **Application Management**: Create and organize applications in dedicated directories
- 📤 **Drag-and-drop Upload**: Upload individual files or a ZIP archive (auto-extracted on upload)
- 🚀 **Multiple Deploy Options**:
  - `http-server` — for static sites (requires `index.html`)
  - `npm` — for Node.js applications (requires `package.json` with a `start` script; auto-runs `npm install` + optional `npm run build` on start; platform assigns a port and injects `PORT` + your env vars)
  - `nginx` — for static sites served by nginx (requires nginx installed; set `NGINX_BIN` if not on `PATH`)
- 🔗 **Central Dashboard**: View and access every deployed application from one place
- ⚙️ **Port Management**: Automatic port allocation in a configurable range (3000–9000 by default)
- 📊 **Status Sync**: `Live` / `Idle` status, reconciled with actual PM2 process state
- 🔒 **Admin Login**: the dashboard and API are gated behind a single admin session (set `ADMIN_USERNAME`/`ADMIN_PASSWORD` in `.env`; the password is bcrypt-hashed on first boot)
- 💾 **Backup & Restore**: export any app as a zip (files + manifest + env) and restore it on the same or another instance. Backups include environment variables (which may contain secrets) — store and share them accordingly
- 📜 **Live Logs**: stream each app's PM2 stdout/stderr from a dedicated logs page — recent history on open, then new lines in real time
- 📈 **Resource Metrics**: per-app CPU / memory / uptime — inline on the dashboard and on a dedicated metrics page with sparkline history (sampled every 10s)
- 🌐 **Bilingual UI**: Chinese / English toggle, persisted per browser
- 🎨 **Editorial Interface**: warm-paper, serif/mono, single accent — a deliberate, non-template look (see [design spec](docs/superpowers/specs/2026-06-28-editorial-ui-redesign-design.md))

Search the dashboard by name or filter for issues. Failed refreshes keep the last known list and its timestamp. The latest deployment log stays accessible. Backup, environment, Git, and delete actions are under **More actions**.

### Deployment and recovery

- Enable automatic rollback per Git app in **Health check**. It is off by default. When a running app fails activation after an update, Microverse tries the last confirmed local revision once, checks it again and pauses automatic updates. The release remains failed with the recovery result attached. Allow for brief downtime. Enable only if reverting code is safe. Database migrations are outside its scope.
- Configured HTTP paths are checked periodically on online apps with a two-second timeout. These observations only affect the dashboard and issue filter. For kuoluosaigai, use `/readyz` and accept only `204` to reject an accidental homepage response. Sort by CPU or memory, or open **More actions → Deployment history** for the latest 30 launches and Git syncs.
- To separate runtime data, set `APP_RUNTIME_ROOT` to an absolute directory outside the apps tree. On npm app start, Microverse creates `<root>/<id>-<name>` and supplies it as `MICROVERSE_DATA_DIR`. Configure the application to use it. Stop writes and migrate existing files separately. External files survive app deletion.
- Set `BACKUP_DIR` to a separate private absolute directory outside the apps tree for scheduled archives. Due dates are checked at startup and every 15 minutes. By default each app gets a daily archive and retains seven copies (`BACKUP_INTERVAL_HOURS`, `BACKUP_KEEP`). Rotation follows a complete, size-checked write. These backups omit managed variable values, environment files and generated PM2 configs. Protect other sensitive files, back up external data and secrets separately, and pause writes if you need a consistent snapshot.

- The dashboard uses a shared PM2 observation. Two consecutive misses mark a running app as missing. A failed poll or three missed intervals indicate unknown status. Stale samples stay in history with a timestamp instead of being shown as live.
- Under **More actions → Health check**, optionally set a local read-only HTTP path such as `/health` and accepted response codes such as `200,204`. Checks run on start, restart and updates to running static sites. They never follow redirects. Clear the path for default behavior.
- **More actions → Git → Roll back** restores the previous local Git revision, or the last confirmed one after a failed activation. It overwrites the working tree, rebuilds npm apps and restarts previously running npm processes. Successful rollback pauses automatic updates until you re-enable them. Local Git objects are required. Back up databases, secrets and runtime data separately.
- ZIP exports and restores stream one file at a time. Health settings are restored. Review the checklist for Git, webhook configuration, omitted variables and domains. Symlinks, webhook secrets and external data require separate handling. Restore into an empty directory with an unused app name. Ordinary uploads use `MAX_FILE_SIZE`. A restore ZIP must be smaller than `MAX_RESTORE_SIZE` (default 512 MiB or the ordinary limit, whichever is larger). Expanded contents must fit `MAX_RESTORE_EXTRACTED_SIZE` (default 2 GiB or 20 times the ordinary limit, whichever is larger), including a manifest of at most 4 MiB. Check capacity in the backup dialog to see minimum byte limits for the current files.


- PM2 must report the process online. By default, launches and restarts also wait up to 15 seconds for TCP on the assigned loopback port. Set `APP_READY_TIMEOUT_MS` to 0 to disable the TCP probe for non-listening workers. The maximum is 120000 ms. TCP readiness does not verify application responses or external domain reachability. Proxy failures appear as warnings.
- A failed Git restart retains the new checkout as pending. A clean retry at the same commit repeats activation without rebuilding. Start a stopped process explicitly. SQLite arbitrates competing port assignments. Existing duplicate ports produce an upgrade warning and are left intact for operator review.
- Backups include managed environment values by default. Uncheck the export option to omit these, `.env` files and generated PM2 configs. Check other files for sensitive information before sharing.
- In an application's `package.json`, use `"microverse": { "buildExclude": ["server/data"] }` for runtime-only files and directories. Paths are exact, relative to the application root. Backup and Git cleanup rules are unchanged.
- For local verification use Node 24, `npm ci`, then `npx playwright install chromium` or set `CHROMIUM_PATH`. Run `npm run verify` for lint, build, tests and a browser regression suite with mocked APIs.

## Screenshots

**Dashboard** — apps as numbered editorial rows (shown here in `Idle` state; running apps show a red `Live` status and a clickable port chip that opens the deployed app):

![Dashboard](docs/assets/dashboard.png)

**Create Application** — underline inputs, hairline select, ink submit button:

![Create App](docs/assets/create-app.png)

**Upload Files** — paper dropzone with the live per-file size limit (`100MB per file`, fetched from `GET /api/config` and driven by `MAX_FILE_SIZE`):

![Upload Files](docs/assets/upload-files.png)

## 📚 Documentation

**New to Microverse?** Start here:
- 📖 [Installation & Usage Guide](README.md) - You're here
- 🚀 [Quick Start Guide](#quick-start) - Get up and running in 5 minutes

**For Developers:**
- 🏗️ [Architecture & Development Guide](CLAUDE.md) - Understand the codebase architecture
- 📋 [Development Progress](PROGRESS.md) - Current status and roadmap
- 🔄 [Daily Workflow Guide](WORKFLOW.md) - How to start/end your workday
- 📚 [Documentation Index](DOCS.md) - Complete documentation overview
- 🎨 [UI Design Spec](docs/superpowers/specs/2026-06-28-editorial-ui-redesign-design.md) - Editorial redesign

## Quick Start

### Prerequisites

- Node.js >= 18.0.0
- npm >= 9.0.0
- [PM2](https://pm2.keymetrics.io/) installed globally (`npm install -g pm2`) for shell administration. Static deployments use the bundled `http-server` dependency.

### Installation

1. Clone the repository:
```bash
git clone <repository-url>
cd microverse
```

2. Install dependencies:
```bash
npm run install:all
```

3. Create environment configuration:
```bash
cp .env.example .env
```

4. Start development servers:
```bash
# Start both frontend and backend in development mode
npm run dev

# Or start them separately:
npm run dev:server  # Backend on http://localhost:5000
npm run dev:client  # Frontend on http://localhost:5173
```

5. Open your browser and navigate to `http://localhost:5173`

### Production Deployment

In production the backend serves both the API and the built frontend UI from a
single port, so you only need to reverse-proxy that one port to your domain.

1. Build the frontend:
```bash
npm run build:client
```

2. Set production env in your `.env` (at minimum):
```env
NODE_ENV=production
PORT=5000                            # the port your reverse proxy targets
SESSION_SECRET=<long random string>  # REQUIRED in production — boot fails fast if empty
ADMIN_USERNAME=admin
ADMIN_PASSWORD=<initial password>    # bcrypt-hashed on first boot, then ignored
```

3. Run the backend — with `NODE_ENV=production` it also serves `client/dist`:
```bash
# directly
npm run start:server

# or under PM2 (cluster mode, zero-downtime reloads)
cd server
npm run pm2:start
```

4. Put a reverse proxy (nginx/caddy/…) in front of `:<PORT>` for your domain
   (TLS termination; and if you expose deployed apps under subdomains, map each
   app subdomain to its assigned port). The proxy is your infrastructure;
   Microverse does not manage it.

> To make deployed-app **Open** links use your domain instead of `localhost`,
> set `APP_PUBLIC_URL_TEMPLATE` (see [Configuration](#configuration)).

#### Fronting the admin UI with nginx

If your own nginx sits in front of `:<PORT>`, three defaults are too small and
will bite large uploads or backup restores:

| Directive | nginx default | Set to | Why |
|---|---|---|---|
| `client_max_body_size` | `1m` | Allow both `MAX_FILE_SIZE` and `MAX_RESTORE_SIZE` plus multipart overhead | uploads and backup restores above 1MB get **413** |
| `proxy_read_timeout` | `60s` | `600s` | large uploads and restores are still synchronous — streaming the body plus ZIP extraction can exceed 60s on slow links/disks. Deploys no longer hold a request (`POST /api/apps/:id/start` answers 202 in ~1s, the cost being the PM2 reconcile), so 600s is belt-and-braces for the file-payload paths, not a start requirement |
| `proxy_send_timeout` | `60s` | `600s` | slow request bodies on poor uplinks |

```nginx
server {
    listen 80;
    server_name microverse.example.com;

    client_max_body_size 100m;
    proxy_read_timeout   600s;
    proxy_send_timeout   600s;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`client_body_timeout` does not need raising: it measures idle time between reads,
not total upload time. Reload after editing with `sudo nginx -t && sudo nginx -s reload`.

#### Environment notes (real-world deployment gotchas)

Collected from an openEuler 24.09 / Node 22 / npm 12 deployment:

- **npm ≥ 12 script policies**: strict `allow-scripts` setups (yours or your
  org's `.npmrc`) block install scripts — `sqlite3` (native binding) and the
  frontend's `esbuild` both need theirs. Allow them explicitly or the install
  fails with `EALLOWSCRIPTS`.
- **Lockfile registry**: `package-lock.json` resolves everything from
  `registry.npmjs.org`. Newer npm treats `resolved` URLs pointing at other
  registries (e.g. an npmmirror mix-in) as untrusted "remote" fetches and can
  refuse them (`EALLOWREMOTE`). Use a mirror via `npm config set registry`
  rather than editing/regenerating the lockfile against a mirror.
- **sqlite3 on Node 22**: `sqlite3@5.1.7` works via its N-API prebuilt binary,
  but `prebuild-install` downloads it from GitHub — on slow/restricted networks
  that can time out. Retry, use a proxy/mirror for the download, or allow a
  source build (toolchain required).
- **PM2 under version managers**. Verify `pm2 -v` and `npm root -g` under
  the same Node version that runs the platform. Static deployments use the
  project's local `http-server` dependency.

### Reverse proxy (subdomain access on port 80)

Apps listen on high ports. To reach them at `http://<app>.yourdomain.com/` on
port 80, enable the platform-managed reverse proxy:

1. Install nginx and ensure its `nginx.conf` includes the conf dir below
   (Debian/Ubuntu include `/etc/nginx/conf.d/*.conf` by default).
2. In `.env` set `PROXY_ENABLED=true` and `APP_PUBLIC_URL_TEMPLATE=http://{name}.yourdomain.com`
   (or set `PROXY_BASE_DOMAIN=yourdomain.com`).
3. Add a DNS record for each app subdomain (or a `*.yourdomain.com` wildcard)
   pointing at this server.
4. Run the platform with enough privilege to write `PROXY_CONF_FILE` and run
   `nginx -s reload` (typically: the PM2 process runs as root, or is in the
   `nginx` group with write access to the conf dir + pid file).

Start/stop/delete an app and the platform regenerates + reloads automatically.
Optionally mark one running app as the **root-domain default** (toggle on its
row) to serve `http://yourdomain.com/` from it. SSL is wired for when you
supply cert paths (`PROXY_SSL_*`); the platform does not issue certificates
itself — obtain them (e.g. `certbot`) and point the config at them.

#### Custom domains (arbitrary domain → port / app)

Besides the auto-generated `<app>.<base-domain>` subdomains, you can map any
external domain to an internal port (any web service on the host) or to a
Microverse app. Add mappings on the **Domain mapping** page at `/routes`
(shown in the dashboard nav when `PROXY_ENABLED=true`), or via the API:

- `GET /api/proxy-routes` - List custom domain mappings
- `POST /api/proxy-routes` - Create a mapping (`{ host, target_type: 'port'|'app', target_port?, target_app_id? }`)
- `PUT /api/proxy-routes/:id` - Update a mapping
- `DELETE /api/proxy-routes/:id` - Delete a mapping

Mappings render into the same `PROXY_CONF_FILE` as the auto subdomain blocks,
placed **before** them (explicit config wins). They are HTTP-only (`listen 80`)
and do **not** require `PROXY_BASE_DOMAIN` — point each custom domain's DNS at
this host and ensure system nginx listens on 80 and includes the conf file. A
mapping to an app only routes while that app is running; stopped apps fall
through (shown as "not running" in the UI).

### Updating an existing deployment

`data/*.sqlite` (apps, env, admin account) and `apps/` (deployed app files) are
gitignored, so untracked data is preserved across updates, and additive schema
changes applied on boot (`CREATE TABLE IF NOT EXISTS`) need no migration step.
A release that rewrites or removes columns still needs a manual migration.

```bash
git pull origin main

# only if dependencies changed in this update:
npm run install:all

# only if the frontend changed in this update:
npm run build:client

# reload the backend (PM2 cluster mode = zero downtime):
pm2 reload microverse-server
# (or restart however you run it)
```

Already-running deployed apps (the http-server/nginx/npm processes PM2 manages)
keep running through the platform update.

> **If you previously hand-edited `server/src/app.js` to serve the frontend**
> (e.g. via an automated deployment tool), the repo now does that officially.
> Drop your local patch before pulling so it doesn't conflict:
> `git checkout -- server/src/app.js` then `git pull`.

#### Updating from the UI

Platforms deployed from a git checkout can update themselves from the dashboard.
Set `SELF_UPDATE_ENABLED=true` in `.env` and reload. Requirements:

- the platform runs from a git checkout (not a copied/tarball deploy)
- a clean working tree (no uncommitted changes) and a non-shallow clone
- the platform runs under PM2 and `PM2_INSTANCE_NAME` matches the online process
- Linux/macOS (self-update is not supported on Windows)
- the tracked branch/remote are configurable via `SELF_UPDATE_REF` (default
  `main`) and `SELF_UPDATE_REMOTE` (default `origin`)

Once enabled, the version badge shows the running commit and offers **Update**
when the remote tip differs from the running commit. The update helper:

1. snapshots the configured DB (default `data/microverse.sqlite`) into
   `data/backups/` (required for unattended updates, best effort for manual updates)
2. does a fast-forward-only pull, then `npm install` (including dev dependencies)
3. builds the client into a staging directory and swaps it into `client/dist`
   only on success
4. reloads the PM2 process and runs a health check
5. rolls the code back and restores `client/dist` if the pull, `npm install`,
   build, reload, or health check fails

Deployed apps keep running throughout. Deployed app files under `apps/` are
untouched (the helper writes update state and backups under `data/`), but the
helper only supports **additive** schema changes — a release that rewrites or
removes columns still needs a manual migration. The main DB is snapshotted
before an unattended update and is **not auto-restored** on rollback, so
schema changes applied by the new version remain; restore
`data/backups/<ts>.sqlite` manually if needed.

If the helper is killed mid-update (for example by a host reboot), the next
version check detects the incomplete state and offers a repair update that
reruns install/build/reload/health. To repair manually instead:
`npm run install:all && npm run build:client && pm2 reload microverse-server`.

The first deployment of this feature is necessarily manual: `git pull`,
`npm run install:all`, `npm run build:client`, `pm2 reload microverse-server`,
then set `SELF_UPDATE_ENABLED=true` and reload again. After that, updates can be
started from the UI.

#### Unattended upgrades and Git polling

An unattended upgrade stops before merging if the platform database is missing or the SQLite snapshot fails. Inspect storage and retry manually. Treat snapshots as sensitive and keep an off-host copy. A newer push during verification defers a release until the next check. After reload or rollback, the helper asks `/api/ready` to verify the running revision and database access.

**More actions → Backup** shows the schedule, the latest outcome and the time and size of the last successful archive. If a deployment overlaps compression, the scheduler discards the partial file and retries on its next pass. A past success does not guarantee an archive still exists. Take separate consistent snapshots of live data written by your application.

Install this release manually once using the commands above. Older helpers can be terminated with their PM2 worker. The new launcher exits before handing off the lock, so the updater survives PM2's default process-tree cleanup. Linux zombies no longer hold the lock.

Platform automation and application polling default to off. Example for repositories using a `verify.yml` push workflow, after editing the root `.env` and reloading the platform:

```dotenv
SELF_UPDATE_ENABLED=true
SELF_UPDATE_AUTO=true
SELF_UPDATE_REQUIRE_CI=true
GIT_POLL_ENABLED=true
GIT_REQUIRE_CI=true
UPDATE_WORKFLOW=verify.yml
UPDATE_INTERVAL_MINUTES=15
UPDATE_WINDOW=02:00-05:00
```

- Both platform switches are required. Use a clean full checkout on `SELF_UPDATE_REF`. Worker 0 checks for releases. The interval is 1–1440 minutes. An empty window permits starts all day. Times are server local with an exclusive end and may cross midnight. Running deployments can finish outside the window.
- Polling covers apps with Auto update enabled. Queued webhooks are rechecked even when general polling is disabled. Disabling an app's switch keeps push notifications without deployment.
- Platform CI defaults on. App CI follows `GIT_POLL_ENABLED` unless explicitly set. The specified GitHub Actions workflow must have a successful latest push run for the exact repository, branch and commit. Missing runs, failures, rate limits or API outages defer deployment. Explicit administrative pulls and platform updates remain available. Automatic Git fetches during app startup also honor the app CI gate.
- Both checks share a workflow filename. For private repos or higher API limits, set `UPDATE_GITHUB_TOKEN` with read-only Actions access. Git credentials remain separate. For hosts other than GitHub, review the risk before disabling the relevant check.
- Platform failure, rollback or interruption pauses automatic upgrades until a manual update or repair succeeds. After an app deployment failure, investigate and re-enable its Git switch. Optional `UPDATE_NOTIFY_URL` receives update failure HTTPS JSON POSTs containing `event`, `app`, `sha`, `status` and `step`. Delivery retries are independent of rollback.
- In **More actions → Git**, copy the public webhook URL and secret to GitHub's webhook settings. Select JSON and push events. Redeliver a push, then refresh diagnostics for the last delivery and verified event. Check the deployment history for completion.

See [the self-update design spec](docs/superpowers/specs/2026-11-04-self-update-design.md)
for the full preflight checks, lock/state model, and failure modes.

### Blue/green Git releases

This is opt-in for trusted hosted apps. Platform upgrades still use PM2 reloads. Keep mutable data outside both checkouts. Use the existing deployment mode for single-writer applications. Check that migrations, jobs and writes are safe during overlap. In-memory chat sessions are process-local.

1. Back up the app. Stop it, then open **More actions → Health check**. Set a meaningful readiness path and accepted 2xx codes, such as `/readyz` and `204`. Enable blue/green and start the app. Stop before changing strategy and disable it before unbinding Git.
2. Budget for two checkouts, overlapping builds and processes, one public port and two internal ports. npm apps must honor `PORT` and `HOST=127.0.0.1`. Firewall internal ports. The TCP forwarder presents a loopback peer to the backend. Handle client addresses at a trusted edge.
3. Pulls and rollbacks prepare the inactive checkout on its own port. Once HTTP and PM2 checks pass, new connections go to the candidate. Keep the previous worker and confirmed SHA during `BLUE_GREEN_OBSERVE_MS=30000` (1000–300000 ms). Confirmation requires two consecutive good samples at the end, using fresh public connections and direct readiness checks.
4. After `BLUE_GREEN_FAILURES=3` consecutive failures (2–10), route back only if the previous worker passes twice. Otherwise leave the route in place for investigation. Both outcomes pause automatic updates and record the failure. Startup reconciles interrupted observations using the previous worker's health.
5. After confirmation, existing connections have `BLUE_GREEN_DRAIN_MS=15000` (0–300000 ms) to drain. The gateway attempts close code 1012 for recognized WebSockets at complete frame boundaries. Clients must reconnect and restore session state. Database changes survive rollback. Stop and start existing blue/green apps once during maintenance to load the new gateway and connection statistics.
6. The dashboard shows both revisions, phase, countdown, connection counts and gateway statistics. History includes duration, sampled PM2 peaks and the scheduled ZIP filename matching the revision. Short jobs can miss sampling. The peaks exclude separate build processes.

During observation the dashboard distinguishes the candidate serving requests from the confirmed commit. After a crash during drain, startup checks the directory, SHA, phase, worker and public port. Failed worker removal raises a separate cleanup issue and a first-failure notification. Retries start after 15 seconds and double up to 15 minutes. They verify the route, release generation and worker PID. If the PID changed, inspect PM2 and ports before a maintenance stop and start. Logs offer the active worker at connection time, gateway, blue or green. Reconnect after cutover to follow the new active worker.

**Offline updates.** When stopped, an app can download and validate a revision and run necessary npm install and build steps. The dashboard shows this revision as staged (`staged_commit`). The last confirmed revision remains the rollback target through repeated downloads. Start successfully to confirm it or roll back before exporting. Scheduled ZIPs wait in the meantime. Earlier releases recorded as successful cannot be retroactively verified.

**Recovery and duplicate pushes.** At startup and every 15 seconds the platform checks for interrupted blue/green recoveries. A new worker can reclaim an abandoned recovery. If neither version is healthy, inspect the app manually. Automatic updates resolve and pin the branch tip even with CI checks off. Duplicate pushes skip deployment, an unavailable remote is retried, and a manual pull can still retry a revision.

Every Git attempt has a release ID. Select two history rows to compare durations, memory peaks and disk usage changes. Match live releases to the last 30 history entries, including phase durations, sampled host peaks and remaining space. The serving revision and last scheduled backup are displayed separately. After an interrupted rollback the platform keeps the original outcome and delivery ID while finishing cleanup.

A failed automatic deployment pauses updates. History, notification and quarantine use the attempted revision, even if a push event arrived late. Once re-enabled, automation skips the last rejected commit and can deploy a new head. Confirm a manual pull in Git to retry the current branch head. Capacity and cleanup failures do not quarantine a commit.

Preflight estimates resource use from the current checkout, observed disk use increases from up to five recent successful releases, and recent app memory samples. By default it checks up to 12,000 entries and flags partial estimates with ≥ and a warning. Configure remaining headroom in MiB with `BLUE_GREEN_RESERVE_DISK_MB` and `BLUE_GREEN_RESERVE_MEMORY_MB`. Each defaults to 0 for advice only. A disk reserve raises the scan budget to 120,000 entries and blocks a release if the estimate remains incomplete. Checks after checkout, install, build and launch protect the serving worker. Host readings and filesystem changes include unrelated processes and can miss short peaks. Use OS quotas for hard limits.

Routes are cached for two seconds per gateway epoch and generation. Only transient SQLite contention permits reuse of a route under ten seconds old in the same generation. Cutovers and shutdown invalidate the cache. Git, npm builds and PM2 inherit separate allowlists. Set runtime variables explicitly per app and keep build configuration in the project.

### Operations and snapshots

**Needs attention** links failed CI, paused updates, missing processes, failed checks and archive problems to their controls. Backups are overdue after one configured interval plus 30 minutes without success. The authenticated `GET /api/system/issues` exposes the same report.

- Scheduled ZIPs check the live directory, generation and commit before and after compression. A deployment, unconfirmed version or concurrent switch defers publication and preserves the previous archive. Git archives include `revision` in `microverse-manifest.json`. Manual exports return HTTP 409 during publication or pending activation.
- The platform database is snapshotted every `SNAPSHOT_INTERVAL_HOURS=24` (1–720) and before upgrades. Once per UTC month the latest image is restored into an empty temporary directory using the mirror if configured. The dashboard reports local, mirror and recovery timestamps. The drill compares administrator records, app identities and proxy mappings. Optionally set `SNAPSHOT_RECOVERY_BUNDLE` to the absolute directory of a trusted offline export to also restore and verify app and runtime files. Refresh the bundle separately and budget space for a full copy. The scheduled drill creates no sessions and starts no apps.
- `SNAPSHOT_KEEP=7` limits local snapshots in `data/backups/`. Optionally set `SNAPSHOT_MIRROR_DIR` to a private existing absolute mount path. To verify identity, set `SNAPSHOT_MIRROR_ID=backup01` and write the same ID into a regular `.microverse-volume` file there. Set `SNAPSHOT_REQUIRE_SEPARATE_VOLUME=true` to reject the local snapshot device. Mirror failure blocks pruning and unattended upgrades. The scheduler retries copying. Manage remote retention and encryption separately.
- Every 15 minutes the scheduler checks the latest mirror mount, file type and size. Every six hours and before a restore drill it checks the recorded SHA-256 digest and SQLite `quick_check`. A stale replica of the same size is replaced only after the local source passes verification. The dashboard shows the time of the drill and the age of its snapshot separately. Upgrading from older records without a digest triggers a new snapshot on the next tick.

- Configured notifications use a separate SQLite queue beside the platform database. Backoff is 15 seconds, 1 minute, 5 minutes and 15 minutes, with five attempts total. Deduplicate using `Idempotency-Key`. The dashboard lists ten recent events. Changing the destination cancels outstanding retries for the previous URL.
- Volumes are checked every five minutes. `DISK_WARN_MB=1024` sets the minimum free MiB. When configured, `UPDATE_NOTIFY_URL` receives `disk_low`, `disk_unavailable` and `disk_recovered` transitions with a volume label, free space and threshold. Checks run on restart and before retrying delivery. Once space recovers, pending alarms are cancelled. A recovery event is sent only for an acknowledged alarm. Low space never triggers automatic removal of app data.

### Verify archives and run a recovery drill

- Under the dashboard issues list, select **Run a recovery drill** to check metadata and the optional full recovery bundle in temporary storage. Allow space for a copy. The drill never replaces the active database or starts apps.
- Local snapshots are inspected every 15 minutes even without a mirror. The latest image gets SHA-256 and SQLite checks every six hours and before drills. The scheduler attempts a fresh snapshot on local damage and reports replacements. If both copies fail verification, investigate and restore from independent backups.
- Each new local snapshot gets a matching `data/snapshot-references/<snapshot filename>.json` file, rotated with the image. Keep a separate trusted copy of each reference and pass it as the last `restore-db` argument. Older snapshots without a trusted reference cannot be verified retrospectively.
- Scheduled ZIPs have independent size, digest and revision records in SQLite. The scheduler inspects the latest file every 15 minutes and hashes it on change and at least every six hours. If damaged it attempts a replacement, reporting outstanding issues while deployment or storage blocks it. Retained records survive app deletion for restore checks. A fresh archive replaces legacy archives without verification records on the next eligible run.
- The dashboard uploads the ZIP for a temporary inspection, shows its revision and verification status, and uploads it again after confirmation with the expected digest. Known mismatches are rejected. Confirm the origin of external archives independently. Protect snapshots and ZIPs with separate encryption and off-host copies.

### Restore on a fresh host

Stop deployments and writes. Use the same Microverse version. Bundles contain password hashes, app credentials, Git secrets, active app files and managed runtime data. Encrypt them for storage and transport. The checksum inventory detects changes but cannot authenticate the source. Keep platform `.env`, certificates, external stores and archives separately. App dependency trees and generated PM2 configs are excluded. Symlinks and special files are rejected.

```bash
# Source
npm run recovery -- export /private/mv-bundle
# After transferring the bundle
npm run recovery -- verify /private/mv-bundle
npm run recovery -- restore /private/mv-bundle /private/mv-restored
# Metadata only, from an individual SQLite snapshot
npm run recovery -- restore-db /private/snapshot.sqlite /private/mv-metadata
```

Full exports and restores compare Git HEAD to the confirmed revision for each binding, including during verification of legacy archives. Finish or roll back unresolved releases and reconcile mismatches before exporting. Full restores preserve rejected revisions. Install Git on both hosts and separately review uncommitted changes and external data.

For metadata recovery, keep the matching `data/snapshot-status.json` in a separate trusted location when the snapshot is created. Run `npm run recovery -- restore-db /private/snapshot.sqlite /private/mv-metadata /private/snapshot-status.json` to check the digest before restoring and the inventory afterwards. Each status file refers only to its latest snapshot. Without it the legacy command warns that freshness cannot be verified.

Use new destination directories. Review and merge the generated `paths.env` into the target configuration. Apps are stopped, ports cleared and automatic updates disabled. Restore app files and runtime data separately for metadata-only restores. Check login, credentials, external paths, routing and each app before moving traffic and enabling updates. Retain the old instance until verified.

#### Encrypt a full migration bundle

Create private key and backup directories outside the plain export. Run `keygen` once and keep an offline copy of the key separate from the archive. Loss of the key prevents recovery. To rotate it, generate a fresh key, seal and verify again, and retain old keys until their archives expire.

```bash
npm run recovery -- keygen /private/keys/recovery.mvkey
npm run recovery -- seal /private/mv-bundle /backups/mv.mvbackup /private/keys/recovery.mvkey
npm run recovery -- verify-sealed /backups/mv.mvbackup /private/keys/recovery.mvkey
npm run recovery -- restore-sealed /backups/mv.mvbackup /private/mv-restored /private/keys/recovery.mvkey
```

`seal` uses AES-256-GCM and requires a filesystem supporting hard links. Existing destinations are never overwritten. Protect or remove the original plaintext after verification. Allow temporary space for decryption and extraction. Contents are authenticated before extraction. For monthly drills, point `SNAPSHOT_RECOVERY_BUNDLE` at the encrypted file and `SNAPSHOT_RECOVERY_KEY_FILE` at a separate key file (absolute paths, Unix mode 600 for the key). The service account needs read access. Protect routine SQLite snapshots and app ZIPs separately.

### Release rehearsal

The rehearsal also stops a second process during observation recovery and checks that two offline updates preserve the last healthy rollback target.

Run `npm run rehearse:releases -- ../kuoluosaigai` with a trusted checkout, Git, Chromium (`npx playwright install chromium`) and network access for dependencies. A temporary Git clone, private PM2 daemon and SQLite database exercise two-browser chat across cutover, WebSocket 1012 and reconnection, rejection of a 503 candidate, public availability, local rollback, queued ZIP contents and SHA, rollback after lost readiness, timed static recovery and pause notifications. **Release rehearsal** runs separately from main verification on GitHub Actions each Sunday at 20:17 UTC and supports manual dispatch.

The rehearsal also interrupts drain and rollback, delays a push event and simulates a failed worker deletion. Run `npm run bench:gateway -- 60 12` for repeated switches between two loopback fixtures with a disposable database. Arguments are seconds (5–3600) and concurrent clients (1–64). Counts, failures and latency percentiles measure local fresh connections only.

## Usage

### Creating an Application

1. Click **+ New app** in the top nav
2. Enter a unique application name (alphanumeric, dash, and underscore only)
3. Select a deployment type:
   - **Static Site (http-server)**: For HTML/CSS/JS static websites
   - **Node.js (npm)**: For Node.js applications with a `package.json` `start` script (dependencies install and an optional build run automatically on start)
   - **Nginx**: For static sites, served by nginx (install nginx separately; set `NGINX_BIN` if not on `PATH`)
4. Submit — the app appears on the dashboard as `Idle`

### Uploading Files

1. On an app's row, click **Upload**
2. Drag files onto the drop zone (or click to pick), including a `.zip` — archives are extracted automatically on upload
3. Allowed types: HTML, CSS, JS, JSON, TXT, MD, images (JPG/PNG/GIF/SVG/ICO), ZIP
4. Click **Upload Files** — you return to the dashboard

### Deploying & Accessing

1. Click **Start** on the app row — a port is assigned automatically. For **npm** apps the first start also runs `npm install` (and `npm run build` if a build script exists), so the button shows **Starting…** until the process is live.
2. The status flips to **Live** and the port becomes a clickable chip
3. Click the port chip to open the deployed app at `http://localhost:<port>`
4. Use **Stop** to take it back to **Idle**

### Managing Applications

- **Start / Stop**: Toggle an app's process via PM2
- **View Directory**: Inspect the deployed files in a modal
- **Upload**: Add or replace files
- **Logs**: Open the app's live log stream (stdout/stderr, history + real-time) on a dedicated page
- **Environment (npm only)**: Click **Environment** on an npm app's row to set key/value env vars (e.g. `API_KEY`). They're injected on the next start — change them, then restart. The platform also assigns each npm app a port and exposes it as `PORT`.
- **Delete**: Remove an app (must be stopped first; its PM2 entry is cleaned up)
- **Refresh**: Re-fetch the app list; status is reconciled with PM2 on each request via the sync endpoint

## Project Structure

```
microverse/
├── server/                 # Backend server
│   ├── src/
│   │   ├── server.js      # Process entry (listens + bootstraps)
│   │   ├── app.js         # createApp() — Express app factory (used by tests)
│   │   ├── config/        # Configuration management
│   │   ├── db/            # Database (SQLite via sqlite3)
│   │   ├── routes/        # API routes
│   │   ├── services/      # Business logic (AppManager / ProcessManager / DeployManager)
│   │   ├── middleware/    # Express middleware (errors, upload)
│   │   └── utils/         # Utility functions (path-helper)
│   └── package.json
├── client/                # Frontend application
│   ├── public/
│   │   └── favicon.svg    # Editorial grid mark
│   ├── src/
│   │   ├── pages/         # React pages (Dashboard, CreateApp, UploadFiles)
│   │   ├── components/    # EditorialShell, AppRow, LanguageSwitcher
│   │   ├── api/           # API client
│   │   ├── i18n/          # zh / en locales
│   │   └── styles/        # index.css (palette + antd neutralization) + editorial.css
│   └── package.json
├── apps/                  # Deployed applications directory (runtime data)
├── data/                  # Database files (runtime data)
└── package.json           # Root workspace configuration
```

## API Endpoints

All endpoints return `{ success, data }` or `{ success: false, error: { message } }`.

> Interactive API docs (Swagger UI): `http://localhost:5000/api-docs` — raw spec at `GET /openapi.json`.

### Applications
- `GET /api/apps` - List all applications
- `GET /api/apps/:id` - Get an application by ID
- `POST /api/apps` - Create an application (body: `{ name, deploy_type }`)
- `DELETE /api/apps/:id` - Delete an application (must be stopped)
- `POST /api/apps/:id/start` - Start (assigns a port, launches via PM2)
- `POST /api/apps/:id/stop` - Stop
- `POST /api/apps/:id/restart` - Restart
- `POST /api/apps/:id/sync` - Reconcile DB status with actual PM2 process state
- `GET /api/apps/:id/files` - List the application's deployed files
- `POST /api/apps/:id/upload` - Upload files (`multipart/form-data`, field `files`; ZIPs auto-extract)
- `GET /api/apps/:id/logs/stream` - Live log stream (SSE; emits recent history then new lines; `?lines=N`, default 100)
- `GET /api/apps/:id/env` - List an app's environment variables
- `PUT /api/apps/:id/env` - Replace an app's environment variables (`{ env: [{ key, value }] }`; applies on next start)

### Reverse proxy (custom domain mappings)
- `GET /api/proxy-routes` - List custom domain mappings
- `POST /api/proxy-routes` - Create a mapping (body: `{ host, target_type: 'port'|'app', target_port?, target_app_id? }`)
- `PUT /api/proxy-routes/:id` - Update a mapping
- `DELETE /api/proxy-routes/:id` - Delete a mapping

### System
- `GET /api/health` - Process liveness
- `GET /api/ready` - Returns 204 after administrator initialization and a successful database read, otherwise 503. An optional `X-Microverse-Revision` header requires the worker to have booted from that full Git SHA.
- `GET /api/config` - Public client configuration (upload limits)
- `GET /` - Server information

## Configuration

Copy `.env.example` to `.env` and adjust:

```env
# Server
PORT=5000
HOST=0.0.0.0
NODE_ENV=development

# CORS
CORS_ORIGIN=http://localhost:5173

# Database
# DB_PATH=./data/microverse.sqlite

# Deployed-app port range
APP_PORT_MIN=3000
APP_PORT_MAX=9000

# File upload limits
MAX_FILE_SIZE=104857600  # 100MB in bytes
MAX_FILES=100

# Deployed-app "Open" link template ({name} -> app name); unset -> http://localhost:<port>
# APP_PUBLIC_URL_TEMPLATE=https://{name}.yourdomain.com

# npm install / build timeouts (ms, default 300000)
NPM_INSTALL_TIMEOUT_MS=300000
NPM_BUILD_TIMEOUT_MS=300000

# Admin auth (single admin) — see notes below
ADMIN_USERNAME=admin
ADMIN_PASSWORD=            # plaintext; used ONCE on first boot to seed a bcrypt hash; ignored afterwards
SESSION_SECRET=            # REQUIRED in production / PM2 cluster (see below)
# SESSION_COOKIE_SECURE=false   # force cookie Secure; default follows PROXY_SSL_ENABLED in production
# SESSION_DB_PATH=data/sessions.sqlite   # shared session store (cluster-safe, survives restarts)

# nginx binary (default 'nginx' = PATH). Used by BOTH the nginx deploy type AND
# the reverse-proxy reload. Must be a real, existing executable — see notes below.
NGINX_BIN=nginx

# PM2
PM2_INSTANCE_NAME=microverse-server

# Reverse proxy (platform-managed nginx edge; opt-in). See "Reverse proxy" above.
# PROXY_ENABLED=false
# PROXY_CONF_FILE=/etc/nginx/conf.d/microverse_apps.conf
# PROXY_BASE_DOMAIN=                # empty -> derived from APP_PUBLIC_URL_TEMPLATE
# PROXY_SSL_ENABLED=false           # SSL structure only; v1 does NOT issue certs
# PROXY_SSL_CERT=/etc/letsencrypt/live/<domain>/fullchain.pem
# PROXY_SSL_CERT_KEY=/etc/letsencrypt/live/<domain>/privkey.pem
```

> The per-file size limit is configured via `MAX_FILE_SIZE` (default 100MB), enforced by the upload middleware, and surfaced to the UI via `GET /api/config`.

**`SESSION_SECRET` — set it in production / PM2 cluster.** Every worker derives the cookie-signing key from it; if left empty, each worker signs with a different random key and rejects the others' cookies (intermittent `401 Authentication required` / random logouts). Use any long random string. Sessions live in `SESSION_DB_PATH` (sqlite), so they're shared across cluster workers and survive restarts.

**`ADMIN_PASSWORD` — first-boot only.** It's plaintext in `.env`, used once (when the `users` table is empty) to seed a bcrypt hash in the DB. Once the admin exists, changing `ADMIN_PASSWORD` in `.env` has **no effect**. To reset the password: set the new value in `.env`, delete the `users` row (or the DB), and restart — `ensureAdmin` re-seeds from the current `.env`.

**`NGINX_BIN` must point at a real nginx executable.** It's used to validate and reload the reverse-proxy config (`nginx -t` / `nginx -s reload`) and to run the nginx deploy type. If it points at a path that doesn't exist (e.g. a stale `nginx-wrapper.sh`), `nginx -t` fails, the platform rolls back the conf, and app subdomains fall through to nginx's default "Welcome to nginx" page. Symptom in logs: `⚠ [proxy] nginx -t failed: ... not found`. Fix: run `which nginx` and set `NGINX_BIN` to that path (or leave it as `nginx` if nginx is on `PATH`).

## Cross-Platform Compatibility

Designed to work on both Windows and Linux:

- **Path handling**: Node.js `path` module everywhere (no string-concatenated paths)
- **Environment variables**: `cross-env` for Windows-compatible scripts
- **File operations**: `fs` APIs instead of shell commands
- **PM2 + Windows**: PM2 fork mode can't launch `.cmd` wrappers (npm, http-server), so `ProcessManager` resolves the JS entry points (`http-server/bin/http-server`, `npm/bin/npm-cli.js`) and runs them with `interpreter: 'node'`
- **nginx deploy type**: nginx is a system binary (not an npm package). Set `NGINX_BIN` (default `nginx`) to point at it; PM2 launches it with `interpreter: 'none'` and `daemon off;`. Per-app `pid`/`error_log`/`access_log` are redirected into the app directory so nginx doesn't need write access to its install prefix.
- **Database**: uses the `sqlite3` package (not `better-sqlite3`, which has Windows compilation issues)

## Development

### Backend Development
```bash
cd server
npm run dev
```

### Frontend Development
```bash
cd client
npm run dev
```

Lint and build the frontend:
```bash
cd client
npm run lint    # ESLint, --max-warnings 0
npm run build   # Vite production build
```

### Tests

Run server tests and client polling tests with Node’s built-in test runner.

```bash
npm test
```

The tests use isolated databases and stub PM2. Run `npm run bench:metrics` for a separate comparison of 100 individual reads and one batched read. It verifies matching results and reports median and p95 times against 18,000 samples in an in-memory SQLite database. These times cover only the latest-sample lookup.

> Note: the suite uses a glob test-runner invocation (`node --test "src/test/**/*.test.js"`) that requires Node ≥ 22; the server runtime itself supports Node ≥ 18 (`engines.node`).

### Database

SQLite stores application metadata. The database file is created automatically at `data/microverse.sqlite` on first server start. To reset it, delete the file and restart the server.

## Troubleshooting

### Port already in use
- Stop the process using that port, or change `PORT` in `.env`

### PM2 commands not found
```bash
npm install -g pm2
# or
npx pm2 list
```

### Database errors
```bash
rm data/microverse.sqlite   # Linux/Mac
del data\microverse.sqlite  # Windows
npm run dev:server
```

## Technology Stack

- **Backend**: Node.js + Express + SQLite (`sqlite3`)
- **Frontend**: React 18 + Vite + Ant Design 5 + react-i18next
- **Process Management**: PM2
- **Cross-Platform**: `path` module, `cross-env`, platform-agnostic APIs

## License

MIT © [kuoluosaigai](https://github.com/kuoluosaigai)

---

**Organization**: [kuoluosaigai](https://github.com/kuoluosaigai) - 这个世界

**Project**: microverse - Deploy your micro worlds
