# Deploy behind an existing reverse proxy

Use this deployment when the server already hosts other sites. It adds one
MiniCodeBridge application container and one MySQL 8.4 container. It
does not start another reverse proxy or claim host ports 80/443.
MySQL uses InnoDB, `utf8mb4` and the case-sensitive, no-pad
`utf8mb4_0900_bin` collation. The application and MySQL are the only services on
the dedicated internal database network; no MySQL host port is published. The
application uses its own database user and receives no MySQL root credential.
The root account is created for connections local to the MySQL container only.

The original `compose.yaml` remains available for a standalone deployment with
its own Caddy instance. Do not combine it with the files below.
That standalone configuration places the application on a dedicated internal
backend network and trusts only Caddy's fixed backend address. Its defaults are
`172.31.253.0/29` and `172.31.253.2`; set `MCB_PROXY_SUBNET` and `MCB_PROXY_IPV4`
together in `.env` if that subnet overlaps an existing network. Only Caddy also
joins the ordinary network for public HTTPS and certificate provisioning.

## Fresh installation with an existing Caddy container

For a local Docker engine with a running Caddy 2 container and a file bind mount
at `/etc/caddy/Caddyfile`, the optional Python 3 installer performs the procedure
below and adds the hostname route to that existing file:

```sh
sudo python3 installers/server/deploy_existing_caddy.py \
  --domain bridge.example.com --proxy-container EXISTING_CADDY --admin admin
```

Run this on the Docker host. It chooses the proxy's sole network or its labelled
Compose default network; use `--network EXISTING_NETWORK` if ambiguous. It
requires write access to the actual bound Caddyfile and Docker access, without
changing either permission. It refuses an existing MiniCodeBridge project,
database volume, `.env`, hostname route (including imports), or network alias.

The installer generates a private `.env` with independent signing, application
database and root database secrets. It builds the application, starts MySQL,
waits for database and application health, and creates the admin account. Credentials are
passed to Python inside the container over standard input, saved in the ignored
`instance/deployment-admin.json` with mode 0600, and never printed in setup logs.
The final output identifies the private file to open for the initial password.
The installer records only the proxy's exact IPv4/IPv6 addresses on the chosen
network as trusted forwarders, alongside loopback for local probes. It does not
trust other containers on that shared network. If the proxy is recreated with
different addresses, update `MCB_TRUSTED_PROXIES` before replacing the application.
Prefer stable proxy addresses in the existing deployment's network configuration.

Before changing the Caddyfile, the installer adapts and validates the candidate
through standard input inside the proxy. It checks that adapting the original
with the same import base produces the original configuration; unusual adapters
that depend on a different working directory require manual integration. No
temporary candidate file is added to an import directory. A private backup and
recovery journal are synchronized to disk, including their parent directory.
The new route is then appended without rewriting the existing configuration or
replacing its bind-mounted inode. Validation and reload follow the append.
Failures undo only a recognized appended suffix and stop only the newly created
application and MySQL services; unrelated concurrent edits require manual recovery. Database data
is retained. Existing containers are not restarted and no additional host port
is published.

A hard process termination or power failure cannot execute normal rollback.
If `instance/caddy-update.json` remains after an interrupted deployment, run:

```sh
sudo python3 installers/server/deploy_existing_caddy.py --recover-caddy
```

This verifies the private journal, file identity, original bytes and known
append prefix before truncating only that prefix. It also works while Docker or
Caddy is stopped. Then reload the existing Caddy container with its ordinary
procedure (or start it if stopped). Keep the generated environment, credentials
and database; the recovery command does not retry fresh installation. If the
file was replaced or contains other edits, the command refuses to overwrite it;
inspect the private backup and reconcile those edits manually. File bind mounts
cannot make an in-place append atomic, so this is a recoverable operation rather
than a claim of uninterrupted recovery after arbitrary storage failure.

Public HTTPS is checked separately. A DNS/certificate/reachability problem is
reported as pending, leaving the configured application and route in place.
Read the final status before treating the URL as ready; native connector pairing
still needs a real client test. This is a fresh-install helper, not an upgrade or
automatic recovery command.

## Prepare

Run the commands from the repository root with Docker Compose v2 and permission
to use the Docker daemon. Inspect the existing proxy, occupied ports and Docker
networks before choosing a connection mode.

For a **new installation**, generate private settings from the repository root:

```sh
python3 installers/server/setup_mysql.py --fresh
```

This creates `.env` with mode 0600, a persistent signing secret, independent
database passwords and `MCB_DATABASE_BACKEND=mysql`. It never prints credentials.
Add the chosen proxy settings to that same file:

```dotenv
MCB_BIND_PORT=18080
MCB_PROXY_NETWORK=
MCB_TRUSTED_PROXIES=
MCB_TRUSTED_HOSTS=bridge.example.com,127.0.0.1
```

The helper also accepts a copied `.env.example` whose signing secret is still
empty. An existing signing secret without an explicit backend is recognized as
a legacy configuration and must use `--prepare-migration` instead. Explicit
SQLite configurations and locally discovered SQLite files cannot be converted
by `--fresh`. No database is migrated or service started by this helper.
The application additionally refuses MySQL startup when the retained SQLite
file exists without a successful import record in the target database.

For an **existing installation**, retain its signing secret and follow
[the offline migration procedure](#migrate-an-existing-sqlite-installation-to-mysql).
Do not run the fresh installer or copy a new environment over its existing one.
Keep the signing secret and both database passwords stable across restarts and
back them up privately with the database. Leave `MCB_ALLOW_HTTP` unset.
No fixed password, default account or remote access credential ships with these files.
Set `MCB_TRUSTED_PROXIES` to comma-separated exact proxy source addresses
(`/32` for IPv4, `/128` for IPv6), plus `127.0.0.1/32,::1/128` for local probes.
Replace the example public hostname in `MCB_TRUSTED_HOSTS`; `127.0.0.1` permits
the container's local health check. Compose rejects an empty setting instead
of starting an application that accepts untrusted forwarding headers.

The generated database settings are:

| Setting | Purpose |
| --- | --- |
| `MCB_DATABASE_BACKEND` | Explicit `mysql` for new production deployments; `sqlite` while preparing a legacy migration. Missing values stop Compose validation. |
| `MCB_MYSQL_HOST`, `MCB_MYSQL_PORT` | `mysql`, `3306` on the private Compose network. |
| `MCB_MYSQL_DATABASE`, `MCB_MYSQL_USER` | Dedicated `minicodebridge` database and non-root application user. |
| `MCB_MYSQL_PASSWORD` | Independently generated application database password. |
| `MCB_MYSQL_ROOT_PASSWORD` | Independently generated administrative password, passed only to MySQL. |

These are initialization credentials for a new MySQL data volume. Editing them
later does not change accounts already stored in MySQL; coordinate credential
rotation with the database before replacing the application. Do not remove the
volume to apply a configuration change. Use `compose config --quiet`, as shown
below; ordinary `compose config` prints interpolated secrets. Avoid exported
`MCB_*` overrides when operating this deployment, because the shell environment
takes precedence over the saved `.env`.

For a hostname such as `bridge.example.com`, point its DNS A record to your
server. Any AAAA record must reach the same deployment over IPv6; do not retain
an unrelated IPv6 target. Configure the hostname and TLS certificate in the
existing reverse proxy. The Flask
application uses relative URLs and needs no public-URL environment variable.

## Choose exactly one connection mode

### Proxy runs directly on the host

Set a free `MCB_BIND_PORT` in `.env`, or keep `18080`. The override publishes that
port on IPv4 loopback only. Configure the existing proxy's upstream as
`http://127.0.0.1:18080` (adjust for the selected port).
Docker forwards that connection to the container; its source is normally the
application network's gateway, not container loopback. Inspect the chosen
network with `docker network inspect minicodebridge_default` and include the
actual gateway/source as one exact `/32` or `/128` in `MCB_TRUSTED_PROXIES`.
For a fresh deployment whose network does not exist yet, temporarily set only
`127.0.0.1/32,::1/128`, run `mcb_compose create server` after defining the helper
below to create the network without starting the service, inspect it, and update
`.env` before `mcb_compose up -d`. Verify login through the host proxy afterward.

```sh
MCB_PROXY_COMPOSE=installers/server/compose.host-proxy.yaml
```

This mode is for a host process. A proxy in a normal Docker bridge network
cannot reach the host's loopback address through its own `127.0.0.1`.

### Proxy runs in Docker

Set `MCB_PROXY_NETWORK` in `.env` to the exact existing network shared with the
trusted proxy. The override joins that external network and adds the dedicated
network alias `minicodebridge`. Configure the proxy's upstream as
`http://minicodebridge:8000`. Check that another container does not already use
this alias on that network. No application port is published on the host.

```sh
MCB_PROXY_COMPOSE=installers/server/compose.docker-proxy.yaml
```

The network must already exist. These files do not connect other containers,
modify the proxy configuration, or add provider-specific routing labels.
Read the trusted proxy's addresses from `docker inspect EXISTING_CADDY`, under
`NetworkSettings.Networks` for the selected network, and set those exact host
addresses in `MCB_TRUSTED_PROXIES`. Do not use the whole shared network range.

## Build, initialize and start

After selecting the mode above, define this helper in the same shell:

```sh
mcb_compose() {
  docker compose --env-file .env \
    -f installers/server/compose.app.yaml \
    -f "$MCB_PROXY_COMPOSE" "$@"
}

mcb_compose config --quiet
mcb_compose build server
mcb_compose up -d --wait --wait-timeout 180 mysql
mcb_compose run --rm --no-deps server \
  flask --app minicodebridge create-admin --username nils
mcb_compose up -d --wait --wait-timeout 180
mcb_compose ps
```

The admin command asks for a freely chosen, nonempty password twice without
echoing it. Run it once per new username; for an existing installation,
keep its accounts and skip this initialization step.

The existing-proxy Compose project is named `minicodebridge`. The new named
volume `mysql-data` stores MySQL data under `/var/lib/mysql`. The existing
`bridge-data` volume remains mounted at `/data`, retaining the original SQLite
database and migration backups. Both survive container replacement and ordinary
`mcb_compose down`; never use `down --volumes` during an update or migration.
Keep the existing project name and any custom volume names, including a
previously customized `server_data` volume. The standalone file retains its
original project naming behavior and its Caddy volume/network identities.
The application image runs as UID/GID `10001:10001` and
initializes `/data` with matching ownership. Docker logs rotate at 10 MiB with
three files retained.

Use one application container and the image's single Gunicorn worker. Active
connector connections belong to that process; increasing replicas or workers
is not supported by this version.

## Update an existing installation

### Automatic update for the existing Docker Caddy deployment

`update_server.py` can run from any current directory, including `/root`, and
can be downloaded outside the checkout. It locates the existing installation
from the regular application's Docker Compose labels. The original installer
usually records `installers/server` as its Compose working directory, so the
updater derives and verifies the repository root from the configured files
instead of treating the shell's directory as the checkout.

Run the bootstrap as root on the Docker host. An optional `--revision` selects
the reviewed full commit ID on `origin/main`; otherwise it selects the fetched
main revision. An explicit `--repo` can disambiguate a checkout candidate; its
paths must still agree with the saved deployment labels. Moved checkouts or
missing/conflicting Compose metadata require reconciliation before updating:

```sh
sudo python3 /path/to/update_server.py --revision REVIEWED_COMMIT
```

The supported installation has one regular `minicodebridge` server container,
the two standard existing-Docker-proxy Compose files, the repository's `.env`,
and the retained `minicodebridge_bridge-data` volume at `/data`. Ambiguous
installations, extra overrides, mismatched paths or volumes, local source edits
and divergent Git history stop the update. Git commands use the checkout's
owner; the updater does not change ownership or globally relax Git trust.

After fast-forwarding `main`, the bootstrap copies the lifecycle script to a
private temporary file before running it in the verified checkout. The script
prepares existing settings, builds the server and checks MySQL health before
stopping SQLite. It then makes the private verified import and activates MySQL
only after success. An already selected MySQL installation skips the import
when its existing container agrees with the saved backend. A partial cutover
or an already imported target requires explicit reconciliation; the updater
does not restart SQLite automatically after an uncertain failure. The original
source and backup remain available. Final health verification checks the
version from the updated source.

This procedure uses the existing reverse proxy and retains the deployment's
signing secret, accounts and pairing. A short download-and-run launcher avoids
pasting the migration implementation into an interactive terminal. Use a
reviewed immutable download and its published checksum when obtaining the
bootstrap remotely.

### Manual update and migration

Keep the existing `.env`, Compose project name, proxy connection mode, and
database volumes. Existing SQLite installations must either complete the
explicit migration below or remain explicitly configured for SQLite; checking
out this update never migrates application data. From the repository root,
first check `git status` and retain
any local source changes before selecting the revision to deploy:

```sh
git fetch origin main
git checkout --detach REVIEWED_COMMIT
```

Replace `REVIEWED_COMMIT` with the full commit ID you intend to run. For an
older configuration, first add `MCB_TRUSTED_PROXIES` and
`MCB_TRUSTED_HOSTS` to its existing `.env` using the exact current addresses and
hostname described above. Keep its existing signing secret. Missing values
cause Compose configuration validation to fail before the service is replaced.
If the proxy's source address later changes, the application fails closed until
the trust setting is updated; it never broadens trust automatically.

### Migrate a deployment created by the original Caddy installer

The original `deploy_existing_caddy.py` wrote only `MCB_SECRET_KEY` and
`MCB_PROXY_NETWORK`. Upgrading that installation requires adding the two trust
settings before Compose can replace the application. After checking out the
reviewed update, run this on the local Docker host from the repository root:

```sh
sudo python3 installers/server/migrate_proxy_trust.py --apply
```

Without `--apply`, the helper previews the discovered values without writing.
It reads the public URL from `instance/deployment-admin.json`, reads the saved
Docker network as data, and verifies that exactly one running Caddy on that
network has the matching hostname route to `minicodebridge:8000`. Caddy's
existing file configuration is adapted read-only; it is not rewritten or
reloaded. The helper adds only the proxy's exact IPv4/IPv6 addresses, plus
loopback for local probes. It does not trust every container on the network.

The original `.env` is privately backed up under `instance/`; replacement is
atomic, retains the signing secret and unrelated settings, and has mode 0600.
Credentials are not printed. Existing nonempty conflicting trust settings,
ambiguous proxies, unrelated routes and unsafe file types are rejected before
replacement. An unchanged second run makes no new backup. If the original URL
record is unavailable, supply `--domain YOUR_PUBLIC_HOSTNAME`; if more than one
proxy is eligible, supply `--proxy-container EXISTING_CADDY`. Both overrides
still require a verified matching route on the configured network.
The helper supports the original installer's simple dotenv layout and ordinary
single-line quoted values. Ambiguous or multiline quoted assignments require
manual configuration and are left unchanged.

This command only migrates configuration. Continue with the application update
below; it does not create an administrator, regenerate secrets, change Caddy,
start containers or delete data.

### Migrate an existing SQLite installation to MySQL

Schedule a maintenance window. Use the same Compose files and project name that
already own the running application and its `bridge-data` volume. If the volume
was renamed locally, preserve that override; do not create an empty replacement
volume. Keep the existing signing secret and do not create the administrator
again. The importer retains account/device identities, password/token hashes,
settings, pairing data and stored monitoring/statistics/audit records.

Run the following commands as the operating-system identity that owns the
private `.env`, with access to the Docker daemon. An installation created by
`sudo python3 deploy_existing_caddy.py` has a root-owned mode-0600 `.env`:
open `sudo -s`, then change to the actual existing repository directory. Keep
all migration commands in that shell; do not relax `.env` permissions.

For the existing **Docker Caddy/proxy** deployment, define the helper again in
this shell; the function from a previous installation shell does not persist:

```sh
MCB_PROXY_COMPOSE=installers/server/compose.docker-proxy.yaml
mcb_compose() {
  docker compose --project-name minicodebridge --env-file .env \
    -f installers/server/compose.app.yaml \
    -f "$MCB_PROXY_COMPOSE" "$@"
}
```

For a **host proxy**, select `installers/server/compose.host-proxy.yaml` instead.
Retain an originally customized project name and any override files. For the
**standalone Caddy deployment**, use its original project name and replace the
helper above with `mcb_compose() { docker compose --env-file .env -f
installers/server/compose.yaml "$@"; }` on one line. These definitions do not run
the fresh-install administrator command.

First prepare the database environment while the old application can still run:

```sh
python3 installers/server/setup_mysql.py --prepare-migration
mcb_compose config --quiet
mcb_compose build server
```

`--prepare-migration` adds only absent or empty settings. It selects `sqlite`
for the original environment format and preserves an already selected backend,
existing credentials, signing secret, comments and unrelated settings. A changed
environment is replaced atomically with mode 0600 after a private backup under
`instance/`. Duplicate, multiline, interpolated database identity settings or
an unsafe file type are rejected. A second unchanged run creates no new backup.
This step does not contact MySQL, switch databases or change proxy configuration.

Stop **every** application process using this SQLite database before running the
importer. For the supported one-container deployment, use:

```sh
mcb_compose stop server
mcb_compose up -d --wait --wait-timeout 180 mysql
mcb_compose run --rm --no-deps -e MCB_DATABASE_BACKEND=mysql server \
  python -m minicodebridge.migration \
    --source /data/minicodebridge.sqlite3 \
    --backup /data/backups/pre-mysql-$(date -u +%Y%m%dT%H%M%SZ).sqlite3
```

The module runs without initializing the Flask application. It opens the source
read-only, creates a consistent private SQLite backup (including committed WAL
data), checks the source, imports into an empty MySQL target and verifies row
counts and content digests before committing. A successful import records its
completion in MySQL. A nonempty target, invalid source, failed check or failed
copy stops the import; it does not enable MySQL or start the application. Keep
the SQLite source and backup, and copy the verified backup and private `.env`
to your ordinary secure backup destination before completing the cutover.
The backup parent must be an owned real directory with mode 0700; the command
creates `/data/backups` that way when absent. Existing backup files are never
overwritten. The importer also rejects unrelated tables, views, triggers or
non-InnoDB target tables. Keep every source writer stopped until cutover;
its source-change check is an additional guard, not a substitute for downtime.

After the importer reports success, edit **only** the backend selection in the
existing `.env` from `MCB_DATABASE_BACKEND=sqlite` to:

```dotenv
MCB_DATABASE_BACKEND=mysql
```

Then start the application and verify it through the existing proxy:

```sh
mcb_compose config --quiet
mcb_compose up -d --no-deps server
mcb_compose ps
curl --fail --show-error https://bridge.example.com/healthz
curl --fail --show-error --head https://bridge.example.com/login
```

Use the real hostname. Sign in with an existing account, confirm the existing
paired computers reconnect without pairing again, and check stored settings,
statistics and monitoring history. MySQL remains unreachable through a host
port and through the proxy's shared network. The existing external network
alias `minicodebridge` still names the application.

If the import fails, leave `MCB_DATABASE_BACKEND=sqlite` and use
`mcb_compose up -d --no-deps server` to resume the retained SQLite database.
If MySQL was selected but has not accepted application writes, stop the
application and explicitly restore `sqlite` before starting it with the same
command. Once new writes have reached MySQL, the retained SQLite file is an
older snapshot: stop the application and reconcile those new writes before
choosing a rollback. Do not delete either volume as a recovery step.

To postpone migration, run only `setup_mysql.py --prepare-migration` and rebuild
the application with `up -d --no-deps --build server`; its explicit `sqlite`
selection keeps the existing database in use and does not start MySQL.

### Rebuild and replace the application

For an already migrated installation using the Docker proxy mode, keep MySQL
running and rebuild and replace only the application service:

```sh
docker compose --project-name minicodebridge --env-file .env \
  -f installers/server/compose.app.yaml \
  -f installers/server/compose.docker-proxy.yaml \
  up -d --no-deps --build server
```

For host proxy mode, replace the second file with `compose.host-proxy.yaml`.
This retains account/device data and the existing proxy configuration. Active
connector connections briefly disconnect when the application is replaced and
reconnect with their existing credentials. Verify `/healthz` and `/login`
afterward; the health response includes the running server version.

Do not rerun the fresh-install helper, regenerate the secret, create the admin
again, or remove a database volume as part of an ordinary update. MySQL database
upgrades and credential rotation are separate maintenance operations; retain a
verified database backup before either.

## Proxy requirements

- Terminate HTTPS for the requested hostname and redirect public HTTP to HTTPS.
- Preserve the host and supply `X-Forwarded-Proto: https` for HTTPS requests.
  `MCB_TRUST_PROXY=1` applies one proxy hop only when the immediate connection
  source matches `MCB_TRUSTED_PROXIES`. Untrusted sources cannot make their
  forwarded address, scheme or host authoritative. `MCB_TRUSTED_HOSTS` limits
  accepted hostnames. Keep direct access to the backend blocked as well.
- Support WebSocket upgrades for `/api/agent/connect` and long-lived responses.
- Disable response buffering for `/api/devices/*/events`. The application sends
  SSE heartbeats every 15 seconds and WebSocket pings every 25 seconds.
- Apply and validate the new hostname route using the existing proxy's normal
  configuration mechanism. These Compose overrides do not change other sites.

## Verify the public deployment

After the proxy route and certificate are active:

```sh
curl --fail --show-error https://bridge.example.com/healthz
curl --fail --show-error --head https://bridge.example.com/login
```

Both should return HTTP 200. Health alone is insufficient: `/healthz` also works
over backend HTTP, while the login page checks HTTPS proxy handling. Verify the
login response includes a `Secure`, `HttpOnly`, `SameSite=Lax` session cookie.
Open the login page, sign in with the created account, and check device pairing
with the native connector. Confirm the authenticated WebSocket connection and
unbuffered events through the actual proxy before reporting full connectivity.

These are deployment configuration files and an operator procedure. Their
presence does not establish that Docker, DNS, certificates or the user's local
OpenCode installation have already been verified on a particular server.
