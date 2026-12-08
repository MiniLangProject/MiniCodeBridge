#!/usr/bin/env bash
# Invoked by update_server.py in the verified existing Docker/Caddy checkout.
set +x
set -Eeuo pipefail
umask 077

trap 'mcb_rc=$?; printf "\nUpdate abgebrochen (Zeile %s). Kein automatischer Datenbank-Rollback.\n" "$LINENO" >&2; exit "$mcb_rc"' ERR
for mcb_key in ${!MCB_@}; do unset "$mcb_key"; done
mcb_root() { if (( EUID == 0 )); then "$@"; else sudo "$@"; fi; }
mcb_fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ -f installers/server/compose.docker-proxy.yaml && -f .env ]] ||
  mcb_fail 'Das vorhandene Installationsverzeichnis wurde nicht korrekt uebergeben.'
mcb_version="$(python3 - <<'PY_VERSION'
import ast
from pathlib import Path
module = ast.parse(Path('server/minicodebridge/__init__.py').read_text())
versions = [node.value.value for node in module.body if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == '__version__' for target in node.targets)
            and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)]
if len(versions) != 1:
    raise SystemExit('Serverversion konnte nicht eindeutig gelesen werden.')
print(versions[0])
PY_VERSION
)"

mcb_compose() {
  mcb_root docker compose --project-name minicodebridge --env-file .env \
    -f installers/server/compose.app.yaml \
    -f installers/server/compose.docker-proxy.yaml "$@"
}

# Read dotenv as data; replace only the backend line, with a private backup.
mcb_env() {
  mcb_root python3 - "$@" <<'PY'
import importlib.util
import os
from pathlib import Path
import sys

root = Path.cwd()
spec = importlib.util.spec_from_file_location('mcb_env_tools', root / 'installers/server/migrate_proxy_trust.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
original, info = helper.read_regular(root / '.env')
text = original.decode('utf-8')
action = sys.argv[1]
if action == 'preflight':
    helper.require_local_engine(helper.docker_query(root, os.environ), os.environ)
    backend = helper.definitions(text, 'MCB_DATABASE_BACKEND')
    if backend and backend[0][1] == 'mysql':
        for key in ('MCB_MYSQL_PASSWORD', 'MCB_MYSQL_ROOT_PASSWORD'):
            value = helper.definitions(text, key)
            if not value or not value[0][1]:
                raise SystemExit('Vorhandene MySQL-Zugangsdaten fehlen; keine neuen Zugangsdaten erzeugt.')
elif action == 'container':
    values = helper.json_result(helper.docker_query(root, os.environ),
                                'inspect', '--format', '{{json .Config.Env}}', sys.argv[2])
    actual = [v.split('=', 1)[1] for v in values if v.startswith('MCB_DATABASE_BACKEND=')]
    configured = helper.definitions(text, 'MCB_DATABASE_BACKEND')
    expected = configured[0][1] if configured and configured[0][1] else 'sqlite'
    if len(actual) > 1 or (actual[0] if actual else 'sqlite') != expected:
        raise SystemExit('Container und .env verwenden verschiedene Datenbanken. Abgebrochene Umstellung zuerst pruefen.')
elif action == 'trust':
    missing = any(not helper.definitions(text, key) or not helper.definitions(text, key)[0][1]
                  for key in ('MCB_TRUSTED_PROXIES', 'MCB_TRUSTED_HOSTS'))
    print('missing' if missing else 'ready')
else:
    found = helper.definitions(text, 'MCB_DATABASE_BACKEND')
    if len(found) != 1 or found[0][1] not in ('sqlite', 'mysql'):
        raise SystemExit('Ungueltige Datenbankauswahl; .env bleibt unveraendert.')
    index, backend, ending = found[0]
    if action == 'read':
        print(backend)
    elif action == 'activate' and backend == 'sqlite':
        lines = text.splitlines(keepends=True)
        lines[index] = 'MCB_DATABASE_BACKEND=mysql' + ending
        backup = helper.apply_environment(root, original, info, ''.join(lines).encode('utf-8'),
                                          backup_prefix='env-before-mysql-cutover-')
        print('MySQL aktiviert. Private Konfigurationssicherung:', backup)
    elif action != 'activate':
        raise SystemExit('Unbekannte Aktion.')
PY
}

mcb_env preflight
mcb_ids="$(mcb_root docker ps -aq \
  --filter label=com.docker.compose.project=minicodebridge \
  --filter label=com.docker.compose.service=server \
  --filter label=com.docker.compose.oneoff=False)"
[[ -n "$mcb_ids" && "$mcb_ids" != *$'\n'* ]] ||
  mcb_fail 'Es muss genau ein vorhandener MiniCodeBridge-Servercontainer gefunden werden.'
mcb_env container "$mcb_ids"
mcb_volume="$(mcb_root docker inspect --format \
  '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$mcb_ids")"
[[ "$mcb_volume" == minicodebridge_bridge-data ]] ||
  mcb_fail 'Abweichender /data-Mount erkannt. Vor dem Update muss dessen bestehende Zuordnung uebernommen werden.'
mcb_trust="$(mcb_env trust)"
if [[ "$mcb_trust" == missing ]]; then
  mcb_root python3 installers/server/migrate_proxy_trust.py --apply
fi
mcb_root python3 installers/server/setup_mysql.py --prepare-migration
mcb_backend="$(mcb_env read)"
mcb_compose config --quiet
mcb_compose build server
# Start the existing database without recreating/upgrading its container.
mcb_compose up -d --no-recreate --wait --wait-timeout 180 mysql

if [[ "$mcb_backend" == sqlite ]]; then
  mcb_compose stop server
  mcb_writers="$(mcb_root docker ps -q --filter "volume=$mcb_volume")"
  [[ -z "$mcb_writers" ]] ||
    mcb_fail 'Ein weiterer Container verwendet die SQLite-Daten. Import abgebrochen.'
  mcb_backup="/data/backups/pre-mysql-$(date -u +%Y%m%dT%H%M%SZ)-$$.sqlite3"
  mcb_compose run --rm --no-deps -T -e MCB_DATABASE_BACKEND=mysql server \
    python -m minicodebridge.migration \
    --source /data/minicodebridge.sqlite3 --backup "$mcb_backup" </dev/null
  # Reached only after a successful, verified import.
  mcb_env activate
  printf 'SQLite-Sicherung im bestehenden Datenvolume: %s\n' "$mcb_backup"
else
  printf 'MySQL ist bereits ausgewaehlt; der SQLite-Import wird uebersprungen.\n'
fi

mcb_compose config --quiet
mcb_compose up -d --no-deps --wait --wait-timeout 180 server
mcb_compose exec -T server python -c \
  'import json,sys,urllib.request; r=json.load(urllib.request.urlopen("http://127.0.0.1:8000/healthz",timeout=5)); assert r=={"status":"ok","version":sys.argv[1]},r; print("Server",r["version"],"ist bereit.")' "$mcb_version" </dev/null
mcb_compose ps
printf '\nUpdate abgeschlossen. Anschliessend das Portal neu laden und anmelden.\n'
