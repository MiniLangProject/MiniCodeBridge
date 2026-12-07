# Deploy behind an existing reverse proxy

Use this deployment when the server already hosts other sites. It adds one
MiniCodeBridge application container and its persistent database volume. It
does not start another reverse proxy or claim host ports 80/443.

The original `compose.yaml` remains available for a standalone deployment with
its own Caddy instance. Do not combine it with the files below.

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

The installer generates a private `.env`, builds one application container,
checks backend health/login, and creates the admin account. Credentials are
passed to Python inside the container over standard input, saved in the ignored
`instance/deployment-admin.json` with mode 0600, and printed after setup. It backs
up the Caddyfile privately, preserves its inode, validates the amended file and
reloads Caddy. Failures during that change trigger restoration and stop only the
new application; database data is retained. It does not restart existing
containers or publish an additional host port.

Public HTTPS is checked separately. A DNS/certificate/reachability problem is
reported as pending, leaving the configured application and route in place.
Read the final status before treating the URL as ready; native connector pairing
still needs a real client test. This is a fresh-install helper, not an upgrade or
automatic recovery command.

## Prepare

Run the commands from the repository root with Docker Compose v2 and permission
to use the Docker daemon. Inspect the existing proxy, occupied ports and Docker
networks before choosing a connection mode.

Create a private `.env` for this deployment, retaining any existing secret if
the application was already installed:

```dotenv
MCB_SECRET_KEY=
MCB_BIND_PORT=18080
MCB_PROXY_NETWORK=
```

Fill `MCB_SECRET_KEY` with a newly generated random value, for example the output
of `openssl rand -hex 32`, then run `chmod 600 .env`. Keep this secret stable
across restarts and back it up with the database. Leave `MCB_ALLOW_HTTP` unset.
No password, default account or remote access credential ships with these files.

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

## Build, initialize and start

After selecting the mode above, define this helper in the same shell:

```sh
mcb_compose() {
  docker compose --env-file .env \
    -f installers/server/compose.app.yaml \
    -f "$MCB_PROXY_COMPOSE" "$@"
}

mcb_compose config --quiet
mcb_compose build
mcb_compose run --rm server \
  flask --app minicodebridge create-admin --username nils
mcb_compose up -d
mcb_compose ps
```

The admin command asks for a password twice without echoing it. Use at least
12 characters. Run it once per new username; for an existing installation,
keep its accounts and skip this initialization step.

The Compose project is named `minicodebridge`. The named volume `bridge-data`
stores account/device state under `/data`; it survives container replacement
and ordinary `mcb_compose down`. The image runs as UID/GID `10001:10001` and
initializes `/data` with matching ownership. Docker logs rotate at 10 MiB with
three files retained.

Use one application container and the image's single Gunicorn worker. Active
connector connections belong to that process; increasing replicas or workers
is not supported by this version.

## Update an existing installation

Keep the existing `.env`, Compose project name, proxy connection mode, and
database volume. From the repository root, first check `git status` and retain
any local source changes before selecting the revision to deploy:

```sh
git fetch origin main
git checkout --detach REVIEWED_COMMIT
```

Replace `REVIEWED_COMMIT` with the full commit ID you intend to run. For an
installation using the Docker proxy mode, rebuild and replace only the
application service:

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

The password-change update in `0.1.0.dev2` requires no database migration or
connector update. Do not rerun the fresh-install helper, regenerate the secret,
create the admin again, or remove the database volume as part of this update.

## Proxy requirements

- Terminate HTTPS for the requested hostname and redirect public HTTP to HTTPS.
- Preserve the host and supply `X-Forwarded-Proto: https` for HTTPS requests.
  `MCB_TRUST_PROXY=1` trusts one proxy's forwarded address, scheme and host;
  the backend must be reachable only through the trusted proxy path.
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
