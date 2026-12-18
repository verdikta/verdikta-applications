#!/usr/bin/env bash
# The test site, https://test.verifiers.verdikta.org: a second, separate instance of the stake attestation site on the
# host that runs https://verifiers.verdikta.org (README, "Running the site", "The test site"). One step per call, as
# root on the host, each one checked before the next:
#
#   ssh <host> 'bash -s' -- <step> [args] < stake-attestation/deploy/test-site.sh
#   ssh -t <host> bash /opt/verdikta-verifiers-test/stake-attestation/deploy/test-site.sh secrets   # the owner, typed
#
# Steps, in order: pre, user, checkout <commit>, scanlimits, keeper, contract <address> <block>, secrets, envcheck,
# client <address>, http, cert agree-tos, start, nginx, status. Then rollback (stop serving the test site; keep its
# files) or purge yes-delete-keeper-key (remove everything of the test site). selftest runs without root, anywhere,
# against this file's own kit (server/test/deployTestSite.test.js runs it in CI).
#
# It never writes a path of the first site's (the V1_* paths below; own() refuses one), never reads a value of its
# environment file, runs nginx -t before every reload, and reads the first site's /api/status after each one. It
# prints no secret: the keeper key is made and written on the host and only its address is printed; the three secrets
# the owner types are read without echo and written by a process that takes them on stdin, never in an argument.
set -euo pipefail
umask 022

SITE=test.verifiers.verdikta.org
USER_NAME=verifiers-test
UNIT=verdikta-verifiers-test
PORT=5010
CHECKOUT=/opt/verdikta-verifiers-test
CONF_DIR=/etc/verdikta-verifiers-test
ENV_FILE=$CONF_DIR/server.env
STATE=/var/lib/verdikta-verifiers-test
WEB_ROOT=/var/www/$SITE
NGINX_SITE=/etc/nginx/sites-available/$SITE
NGINX_LINK=/etc/nginx/sites-enabled/$SITE
SNIPPET=/etc/nginx/snippets/$SITE-headers.conf
UNIT_FILE=/etc/systemd/system/$UNIT.service
CERT_DIR=/etc/letsencrypt/live/$SITE
ACME_ROOT=/var/www/html
BACKUP_DIR=/root/test-verifiers-backups
REPO=https://github.com/verdikta/verdikta-applications

# The first site's: read for its health, never written.
V1_SITE=verifiers.verdikta.org
V1_UNIT=verdikta-verifiers
V1_USER=verifiers
V1_PATHS=(/opt/verdikta-verifiers /etc/verdikta-verifiers /var/lib/verdikta-verifiers "/var/www/$V1_SITE"
  "/etc/nginx/sites-available/$V1_SITE" "/etc/nginx/sites-enabled/$V1_SITE" "/etc/nginx/snippets/$V1_SITE-headers.conf"
  "/etc/letsencrypt/live/$V1_SITE" "/etc/letsencrypt/renewal/$V1_SITE.conf" "/etc/systemd/system/$V1_UNIT.service")
OWN_PATHS=("$CHECKOUT" "$CONF_DIR" "$ENV_FILE" "$STATE" "$WEB_ROOT" "$NGINX_SITE" "$NGINX_LINK" "$SNIPPET" "$UNIT_FILE"
  "$CERT_DIR" "$BACKUP_DIR")

die() { echo "test-site: $*" >&2; exit 1; }
say() { echo "== $*"; }

# A path this script may write: never one of the first site's, nor anything inside one.
own() {
  local p
  for p in "${V1_PATHS[@]}"; do
    [[ "$1" == "$p" || "$1" == "$p/"* ]] && die "refusing $1: the first site's ($p)"
  done
  return 0
}
for p in "${OWN_PATHS[@]}"; do own "$p"; done
[[ "$USER_NAME" != "$V1_USER" && "$UNIT" != "$V1_UNIT" && "$SITE" != "$V1_SITE" ]] || die "a name of the first site's"

# The kit: this file's own folder when it is a file (selftest), else the test site's checkout's (bash -s on the host).
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  KIT=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
else
  KIT=$CHECKOUT/stake-attestation/deploy
fi
APP=$(dirname "$KIT")

need_root() { [[ $(id -u) -eq 0 ]] || die "run as root"; }
uid_of() { id -u "$USER_NAME"; }
as_user() { (cd /tmp && sudo -u "$USER_NAME" XDG_RUNTIME_DIR="/run/user/$(uid_of)" "$@"); }

# One site's /api/status, through this host's nginx (addressed by name, connected to loopback) or on its own port, as
# a line of the fields that say whether it is healthy. The answer holds no secret.
status_line() { # <url> [--resolve host:port:127.0.0.1]
  local url=$1; shift
  curl -fsS --max-time 15 "$@" "$url" | node -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      let j;
      try { j = JSON.parse(s); } catch { console.log("no status answer"); process.exitCode = 4; return; }
      const k = j.keeper ?? {};
      console.log(`contract ${j.contract} chain ${j.chainId} fresh ${j.indexer?.fresh} events ${j.indexer?.events} ` +
        `cursor ${j.indexer?.cursor?.number} keeper ${k.address ?? "-"} inflight ${k.inflight === null ? "null" : JSON.stringify(k.inflight)} ` +
        `error ${j.indexer?.error ?? k.error ?? "null"}`);
      if (j.indexer?.fresh !== true) process.exitCode = 3;
    });'
}
v1_status() { status_line "https://$V1_SITE/api/status" --resolve "$V1_SITE:443:127.0.0.1"; }
v1_check() {
  local line
  if line=$(v1_status); then echo "first site ok: $line"; else die "THE FIRST SITE IS NOT FRESH after this step: ${line:-no answer}. Run: rollback"; fi
}
nginx_reload() {
  nginx -t || return 1
  systemctl reload nginx || return 1
  sleep 3
  v1_check
}

# NAME=value in the environment file, in place of the template's line of that name (a setting, or a commented
# default), else appended. For values that are no secret: paths, addresses, numbers.
set_env() {
  local name=$1 value=$2 tmp
  [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || die "bad name $name"
  [[ "$value" != *$'\n'* ]] || die "$name: a value on one line"
  tmp=$(mktemp "$ENV_FILE.XXXXXX")
  awk -v n="$name" -v v="$value" '
    !done && ($0 ~ ("^" n "=") || $0 ~ ("^# ?" n "=")) { print n "=" v; done = 1; next }
    { print }
    END { if (!done) print n "=" v }' "$ENV_FILE" > "$tmp"
  chown "root:$USER_NAME" "$tmp" && chmod 0640 "$tmp" && mv "$tmp" "$ENV_FILE"
}
# The same for a secret, read from stdin, so it is in no process's arguments; the file is replaced whole.
set_secret() {
  local name=$1
  [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] || die "bad name $name"
  ENV_FILE="$ENV_FILE" GID="$(getent group "$USER_NAME" | cut -d: -f3)" NAME="$name" node -e '
    const fs = require("fs");
    let v = ""; process.stdin.on("data", (c) => (v += c)).on("end", () => {
      v = v.replace(/\r?\n$/, "");
      if (!v || /[\r\n]/.test(v)) { console.error(`${process.env.NAME}: empty or more than one line; nothing written`); process.exit(1); }
      const file = process.env.ENV_FILE, name = process.env.NAME;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const i = lines.findIndex((l) => l.startsWith(`${name}=`) || new RegExp(`^# ?${name}=`).test(l));
      if (i >= 0) lines[i] = `${name}=${v}`; else lines.splice(lines.length - 1, 0, `${name}=${v}`);
      const tmp = `${file}.${process.pid}`;
      fs.writeFileSync(tmp, lines.join("\n"), { mode: 0o640 });
      fs.chownSync(tmp, 0, Number(process.env.GID));
      fs.renameSync(tmp, file);
    });'
}
empty_settings() { grep -E '^[A-Z][A-Z0-9_]*=$' "$ENV_FILE" | cut -d= -f1 || true; }
is_set() { grep -qE "^$1=.+" "$ENV_FILE"; }

# The client's agents' documents name the first site and its branch (client/public/agents.txt, llms.txt). In this
# site's build exactly two strings are rewritten, and nothing else: the first site's origin, https://verifiers.verdikta.org,
# becomes this site's, and the tool's clone line, `git clone --branch main <the repository>`, clones the beacon branch,
# whose tool this site runs. Each must be found before and gone after, so a change to the documents' wording stops the
# install here instead of passing silently (README, "The test site").
V1_ORIGIN='https://verifiers.verdikta.org'
V1_CLONE='git clone --branch main https://github.com/verdikta/verdikta-applications.git'
TEST_CLONE='git clone --branch beacon https://github.com/verdikta/verdikta-applications.git'
rewrite_agents_docs() { # <folder with agents.txt and llms.txt>
  local f
  grep -qF "$V1_CLONE" "$1/agents.txt" || die "agents.txt has no line '$V1_CLONE' to rewrite: the documents changed"
  for f in "$1/agents.txt" "$1/llms.txt"; do
    [[ -f "$f" ]] || die "no $f"
    grep -qF "$V1_ORIGIN" "$f" || die "$f names no $V1_ORIGIN to rewrite: the documents changed"
    FROM_ORIGIN="$V1_ORIGIN" TO_ORIGIN="https://$SITE" FROM_CLONE="$V1_CLONE" TO_CLONE="$TEST_CLONE" \
      perl -pi -e 's/\Q$ENV{FROM_CLONE}\E/$ENV{TO_CLONE}/g; s/\Q$ENV{FROM_ORIGIN}\E/$ENV{TO_ORIGIN}/g;' "$f"
    ! grep -nF -e "$V1_ORIGIN" -e "$V1_CLONE" "$f" || die "$f still holds a string the rewrite replaces (above)"
  done
  grep -qF "$TEST_CLONE" "$1/agents.txt" || die "agents.txt does not clone the beacon branch"
  grep -qF "https://$SITE/" "$1/agents.txt" || die "agents.txt does not name https://$SITE/"
}

# The HTTP server alone, between the conf's marker lines: what answers certbot before the certificate exists.
http_block() { sed -n '/^# ---- BEGIN http/,/^# ---- END http/p' "$1"; }

step=${1:-}
shift || true
case "$step" in

pre)
  need_root
  say "the first site: unit $(systemctl is-active $V1_UNIT), status"; v1_check
  say "port $PORT"; if ss -ltnH "sport = :$PORT" | grep -q .; then die "port $PORT is taken"; else echo "free"; fi
  say "the test site's paths (none should exist before the first install)"
  for p in "${OWN_PATHS[@]}"; do [[ -e "$p" ]] && echo "exists: $p" || echo "absent: $p"; done
  say "user $USER_NAME: $(getent passwd $USER_NAME >/dev/null && echo exists || echo absent)"
  say "root's Docker: $(systemctl is-enabled docker.service docker.socket containerd.service 2>&1 | tr '\n' ' ')"
  say "cgroup delegation: $([[ -f /etc/systemd/system/user@.service.d/delegate.conf ]] && echo present || echo MISSING)"
  say "DNS for $SITE"
  echo "A    $(getent ahostsv4 $SITE | awk '{print $1}' | sort -u | tr '\n' ' ')(host: $(ip -o -4 addr show scope global | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' '))"
  echo "AAAA $(getent ahostsv6 $SITE | awk '{print $1}' | grep -v '^::ffff:' | sort -u | tr '\n' ' ')(host: $(ip -o -6 addr show scope global | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' '))"
  say "nginx -t"; nginx -t
  say "disk"; df -h / | tail -1
  ;;

user)
  need_root
  if ! getent passwd "$USER_NAME" >/dev/null; then
    useradd --create-home --shell /usr/sbin/nologin "$USER_NAME"
    echo "user $USER_NAME made, uid $(uid_of)"
  fi
  grep -q "^$USER_NAME:" /etc/subuid && grep -q "^$USER_NAME:" /etc/subgid || die "$USER_NAME has no subordinate ids"
  loginctl enable-linger "$USER_NAME"
  systemctl start "user@$(uid_of).service"
  for _ in $(seq 1 20); do [[ -S "/run/user/$(uid_of)/systemd/private" ]] && break; sleep 1; done
  if ! as_user systemctl --user is-active --quiet docker 2>/dev/null; then
    as_user dockerd-rootless-setuptool.sh install
  fi
  as_user systemctl --user is-active docker
  echo "rootless: $(cd /tmp && sudo -u "$USER_NAME" DOCKER_HOST="unix:///run/user/$(uid_of)/docker.sock" docker info --format '{{.SecurityOptions}}')"
  say "root's Docker (must stay disabled): $(systemctl is-enabled docker.service docker.socket containerd.service 2>&1 | tr '\n' ' ')"
  ;;

checkout)
  need_root
  commit=${1:-}
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "usage: checkout <the release commit, 40 hex>"
  getent passwd "$USER_NAME" >/dev/null || die "run step user first"
  if [[ ! -d "$CHECKOUT/.git" ]]; then git clone --quiet "$REPO" "$CHECKOUT"; fi
  git -C "$CHECKOUT" fetch --quiet origin
  git -C "$CHECKOUT" checkout --quiet --detach "$commit"
  echo "checkout $(git -C "$CHECKOUT" rev-parse HEAD)"
  (cd "$CHECKOUT/stake-attestation/server" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  (cd "$CHECKOUT/stake-attestation/builder" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  install -d -m 0750 -o root -g "$USER_NAME" "$CONF_DIR"
  install -m 0644 "$KIT/builder.json" "$CONF_DIR/builder.json"
  if [[ -f "$ENV_FILE" ]]; then
    echo "kept $ENV_FILE (compare it with deploy/server.env.example and deploy/test-site.env by hand)"
  else
    install -m 0640 -o root -g "$USER_NAME" "$KIT/server.env.example" "$ENV_FILE"
    while IFS='=' read -r name value; do set_env "$name" "$value"; done < <(grep -E '^[A-Z][A-Z0-9_]*=' "$KIT/test-site.env")
    set_env DOCKER_HOST "unix:///run/user/$(uid_of)/docker.sock"
    echo "wrote $ENV_FILE from the template and test-site.env"
  fi
  say "empty settings (filled by steps keeper, contract and secrets):"; empty_settings
  ;;

scanlimits)
  need_root
  (cd /tmp && sudo -u "$USER_NAME" DOCKER_HOST="unix:///run/user/$(uid_of)/docker.sock" \
    node "$CHECKOUT/stake-attestation/deploy/check-scan-limits.mjs")
  ;;

keeper)
  need_root
  # A new account, made here and written straight into the environment file; only its address is printed.
  if ! is_set SA_KEEPER_PRIVATE_KEY; then
    (cd "$CHECKOUT/stake-attestation/server" && node -e '
      const { Wallet } = require("ethers");
      const w = Wallet.createRandom();
      process.stdout.write(w.privateKey);' | set_secret SA_KEEPER_PRIVATE_KEY)
    echo "a new keeper key is in $ENV_FILE"
  fi
  (cd "$CHECKOUT/stake-attestation/server" && ENV_FILE="$ENV_FILE" node -e '
    const { Wallet } = require("ethers");
    const line = require("fs").readFileSync(process.env.ENV_FILE, "utf8").split("\n").find((l) => l.startsWith("SA_KEEPER_PRIVATE_KEY="));
    console.log(`keeper address ${new Wallet(line.slice("SA_KEEPER_PRIVATE_KEY=".length)).address}`);')
  ;;

contract)
  need_root
  address=${1:-}; block=${2:-}
  [[ "$address" =~ ^0x[0-9a-fA-F]{40}$ && "$block" =~ ^[0-9]+$ ]] || die "usage: contract <StakeAttestation address> <deploymentBlock>"
  systemctl is-active --quiet "$UNIT" && die "$UNIT is running: stop it before changing its contract"
  lower=$(tr 'A-F' 'a-f' <<<"$address")
  set_env SA_CONTRACT_ADDRESS "$address"
  set_env SA_FROM_BLOCK "$block"
  set_env SA_DATA_DIR "$STATE/data-${lower:0:10}"
  echo "contract $address from block $block, data folder $STATE/data-${lower:0:10}"
  ;;

secrets)
  need_root
  [[ -t 0 ]] || die "secrets reads from a terminal: ssh -t <host> bash $CHECKOUT/stake-attestation/deploy/test-site.sh secrets"
  for name in SA_RPC_URL SA_PINATA_JWT SA_BUILD_WORKFLOW_TOKEN; do
    if is_set "$name"; then
      read -r -p "$name is set. Replace it? [y/N] " yes
      [[ "$yes" == y || "$yes" == Y ]] || continue
    fi
    read -r -s -p "$name (not shown): " value; echo
    if [[ "$name" == SA_RPC_URL && "$value" != https://* ]]; then unset value; die "SA_RPC_URL must be an https URL"; fi
    printf '%s' "$value" | set_secret "$name"
    unset value
    echo "$name written"
  done
  ;;

envcheck)
  need_root
  stat -c '%U:%G %a %n' "$ENV_FILE"
  empty=$(empty_settings)
  if [[ -n "$empty" ]]; then echo "EMPTY: $empty"; exit 1; fi
  echo "no empty setting"
  ;;

client)
  need_root
  address=${1:-}
  [[ "$address" =~ ^0x[0-9a-fA-F]{40}$ ]] || die "usage: client <StakeAttestation address>"
  cd "$CHECKOUT/stake-attestation"
  cp deploy/client.env client/.env.production.local
  sed -i "s/^VITE_SA_CONTRACT=.*/VITE_SA_CONTRACT=$address/" client/.env.production.local
  (cd client && npm ci --ignore-scripts --no-audit --no-fund && npm run build)
  rewrite_agents_docs client/dist
  if [[ -d "$WEB_ROOT" ]]; then
    install -d -m 0700 "$BACKUP_DIR"
    b="$BACKUP_DIR/www-$(date -u +%Y%m%dT%H%M%SZ)"; cp -a "$WEB_ROOT" "$b"; echo "backup $b"
  fi
  install -d -m 0755 "$WEB_ROOT"
  rsync -a --delete client/dist/ "$WEB_ROOT/"
  echo "client for $address in $WEB_ROOT"
  ;;

http)
  need_root
  [[ -f "$CERT_DIR/fullchain.pem" ]] && die "the certificate exists: use step nginx"
  install -m 0644 "$KIT/nginx/$SITE-headers.conf" "$SNIPPET"
  http_block "$KIT/nginx/$SITE.conf" > "$NGINX_SITE"
  ln -sfn "$NGINX_SITE" "$NGINX_LINK"
  if ! nginx_reload; then rm -f "$NGINX_LINK" "$NGINX_SITE"; nginx -t; die "nginx -t failed: the test site is removed again, nothing reloaded"; fi
  echo "HTTP $(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' --resolve "$SITE:80:127.0.0.1" "http://$SITE/")"
  ;;

cert)
  need_root
  [[ "${1:-}" == agree-tos ]] || die "usage: cert agree-tos (only once the owner has accepted Let's Encrypt's terms for this name)"
  v4=$(getent ahostsv4 "$SITE" | awk '{print $1}' | sort -u)
  v6=$(getent ahostsv6 "$SITE" | awk '{print $1}' | grep -v '^::ffff:' | sort -u || true)
  ip -o -4 addr show scope global | grep -qw "${v4:-none}" || die "$SITE's A record (${v4:-none}) is not this host"
  [[ -z "$v6" ]] || ip -o -6 addr show scope global | grep -qiw "$v6" || die "$SITE's AAAA record ($v6) is not this host"
  # the hook checks the config before the reload, at every renewal too
  certbot certonly --webroot -w "$ACME_ROOT" -d "$SITE" --non-interactive --agree-tos \
    --deploy-hook 'nginx -q -t && systemctl reload nginx'
  certbot certificates --cert-name "$SITE" 2>/dev/null | grep -E 'Domains|Expiry'
  v1_check
  ;;

start)
  need_root
  [[ -z "$(empty_settings)" ]] || die "empty settings: $(empty_settings | tr '\n' ' ')(steps keeper, contract, secrets)"
  install -m 0644 "$KIT/systemd/$UNIT.service" "$UNIT_FILE"
  systemctl daemon-reload
  systemctl enable --now "$UNIT"
  fresh=no
  for i in $(seq 1 45); do
    if line=$(status_line "http://127.0.0.1:$PORT/api/status" 2>/dev/null); then fresh=yes; echo "test site fresh after ~$((i * 4)) s: $line"; break; fi
    sleep 4
  done
  if [[ $fresh != yes ]]; then
    echo "last answer: ${line:-none}"
    journalctl -u "$UNIT" -n 30 --no-pager | sed -E 's#https?://[^ ]+#<url>#g'
    die "not fresh after 3 min"
  fi
  v1_check
  ;;

nginx)
  need_root
  [[ -f "$CERT_DIR/fullchain.pem" ]] || die "no certificate yet: step cert"
  install -d -m 0700 "$BACKUP_DIR"
  [[ -f "$NGINX_SITE" ]] && cp -a "$NGINX_SITE" "$BACKUP_DIR/nginx-site.before"
  [[ -f "$SNIPPET" ]] && cp -a "$SNIPPET" "$BACKUP_DIR/nginx-headers.before"
  install -m 0644 "$KIT/nginx/$SITE-headers.conf" "$SNIPPET"
  install -m 0644 "$KIT/nginx/$SITE.conf" "$NGINX_SITE"
  ln -sfn "$NGINX_SITE" "$NGINX_LINK"
  if ! nginx_reload; then
    [[ -f "$BACKUP_DIR/nginx-site.before" ]] && cp -a "$BACKUP_DIR/nginx-site.before" "$NGINX_SITE"
    [[ -f "$BACKUP_DIR/nginx-headers.before" ]] && cp -a "$BACKUP_DIR/nginx-headers.before" "$SNIPPET"
    nginx -t
    die "nginx -t failed: the earlier test site config is back, nothing reloaded"
  fi
  echo "test site: $(status_line "https://$SITE/api/status" --resolve "$SITE:443:127.0.0.1")"
  for p in / /agents.txt /llms.txt; do
    echo "$p $(curl -s -o /dev/null -w '%{http_code} %{content_type}' --resolve "$SITE:443:127.0.0.1" "https://$SITE$p")"
  done
  ;;

status)
  echo "first site: unit $(systemctl is-active $V1_UNIT); $(v1_status || true)"
  echo "test site:  unit $(systemctl is-active $UNIT 2>/dev/null || true); $(status_line "http://127.0.0.1:$PORT/api/status" 2>/dev/null || echo 'no answer on its port')"
  if [[ -f "$CERT_DIR/fullchain.pem" ]]; then echo "test site through nginx: $(status_line "https://$SITE/api/status" --resolve "$SITE:443:127.0.0.1" || true)"; fi
  if [[ -d "$CHECKOUT/.git" ]]; then echo "test checkout $(git -C "$CHECKOUT" rev-parse --short HEAD)"; fi
  ;;

rollback)
  # Stop serving the test site and take it out of nginx. Its user, checkout, environment file, state, web root and
  # certificate stay, so a reinstall is the steps start and nginx again (purge removes them).
  need_root
  if [[ -f "$UNIT_FILE" ]]; then systemctl disable --now "$UNIT" || true; rm -f "$UNIT_FILE"; systemctl daemon-reload; fi
  rm -f "$NGINX_LINK" "$NGINX_SITE" "$SNIPPET"
  nginx_reload || die "nginx -t failed after removing the test site: look at /etc/nginx/sites-enabled"
  echo "the test site is stopped and out of nginx"
  ;;

purge)
  # Everything of the test site's, the keeper key with it (its account's ETH stays on chain, out of reach).
  need_root
  [[ "${1:-}" == yes-delete-keeper-key ]] || die "usage: purge yes-delete-keeper-key (run rollback first)"
  [[ -f "$UNIT_FILE" || -e "$NGINX_LINK" ]] && die "run rollback first"
  [[ -d "$CERT_DIR" ]] && certbot delete --cert-name "$SITE" --non-interactive
  if getent passwd "$USER_NAME" >/dev/null; then
    as_user dockerd-rootless-setuptool.sh uninstall || true
    as_user rootlesskit rm -rf "/home/$USER_NAME/.local/share/docker" || true
    loginctl disable-linger "$USER_NAME"
    systemctl stop "user@$(uid_of).service" || true
    userdel -r "$USER_NAME"
  fi
  rm -rf "$CHECKOUT" "$CONF_DIR" "$STATE" "$WEB_ROOT" "$BACKUP_DIR"
  v1_check
  echo "purged"
  ;;

selftest)
  # No root, no host: the guards, the HTTP block and the agents' documents, on this file's own kit.
  for p in "${V1_PATHS[@]}" "/opt/verdikta-verifiers/x" "/var/lib/verdikta-verifiers/data"; do
    if (own "$p") 2>/dev/null; then die "own() took $p"; fi
  done
  block=$(http_block "$KIT/nginx/$SITE.conf")
  [[ $(grep -c '^server {' <<<"$block") -eq 1 ]] || die "the HTTP block is not one server"
  grep -q "listen 80;" <<<"$block" && grep -q "server_name $SITE;" <<<"$block" && ! grep -q ssl <<<"$block" || die "the HTTP block is not the HTTP server"
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  cp "$APP/client/public/agents.txt" "$APP/client/public/llms.txt" "$tmp/"
  rewrite_agents_docs "$tmp" >/dev/null
  echo "selftest ok"
  ;;

*)
  sed -n '2,13p' "${BASH_SOURCE[0]:-/dev/null}" 2>/dev/null || true
  die "usage: test-site.sh <step> [args]"
  ;;
esac
