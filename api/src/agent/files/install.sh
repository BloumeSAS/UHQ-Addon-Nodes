# ─── UHQ Node — script d'installation (les variables BASE, TOKEN, DEFAULT_PORT, DEFAULT_NAME, MODE sont ajoutées au-dessus) ───
# Vérifications préalables AVANT toute modification du système, puis questions (si un terminal est disponible), puis installation.
# Sans terminal (installation automatisée) : valeurs par défaut, ou variables UHQ_NAME, UHQ_PORT, UHQ_YES=1.
set -uo pipefail
# Options (curl … | sudo bash -s -- --yes --name "Paris 1" --port 28900 --ipv6-only) :
#   --yes / -y           aucune question (valeurs par défaut ou options ci-dessous)
#   --name NOM           nom de la node        --port PORT   port du proxy
#   --ipv4-only          IPv4 seule (IPv6 désactivée)   --ipv6-only   IPv6 seule (IPv4 exclues du pool)
NODE_MODE=""
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) UHQ_YES=1;;
    --name) UHQ_NAME="${2:-}"; shift;;
    --name=*) UHQ_NAME="${1#*=}";;
    --port) UHQ_PORT="${2:-}"; shift;;
    --port=*) UHQ_PORT="${1#*=}";;
    --ipv4-only) NODE_MODE=ipv4-only;;
    --ipv6-only) NODE_MODE=ipv6-only;;
    -h|--help) sed -n '2,12p' "$0" 2>/dev/null; echo "Options : --yes --name NOM --port PORT --ipv4-only --ipv6-only"; exit 0;;
    *) echo "Option inconnue : $1 (--help)"; exit 1;;
  esac
  shift
done
DIR=/opt/uhq-node
MIN_DISK_MB=3072
MIN_RAM_MB=256

if [ -t 1 ]; then R=$'\e[31m'; G=$'\e[32m'; Y=$'\e[33m'; B=$'\e[1m'; N=$'\e[0m'; else R=; G=; Y=; B=; N=; fi
ok()   { echo "  ${G}✓${N} $*"; }
warn() { echo "  ${Y}!${N} $*"; }
STAGE=checks
DONE=0
NAME=""
HOSTN="$(hostname 2>/dev/null || echo serveur)"
# Progression envoyée au panel (la page Nodes affiche « installation en cours ») — jamais bloquant.
report() { # report <étape> <état> [message]
  local msg
  msg="$(printf '%s' "${3:-}" | tr -d '"\\' | cut -c1-200)"
  curl -fsS --max-time 5 -o /dev/null -H 'Content-Type: application/json' -X POST "$BASE/api/agent/progress" \
    -d "{\"token\":\"$TOKEN\",\"step\":\"$1\",\"status\":\"$2\",\"hostname\":\"$HOSTN\",\"name\":\"$(printf '%s' "$NAME" | tr -d '"\\')\",\"message\":\"$msg\"}" 2>/dev/null || true
}
fail() {
  echo ""; echo "${R}✗ $*${N}" >&2
  case "$STAGE" in checks|config) echo "  Rien n'a été modifié sur ce serveur." >&2;; esac
  DONE=1; report "$STAGE" failed "$*"; exit 1
}
# Ctrl+C, fermeture de la session SSH ou erreur imprévue : le panel retire l'installation en cours.
on_exit() {
  local c=$?
  [ "$DONE" = 1 ] && return
  if [ "$c" = 130 ] || [ "$c" = 0 ]; then report "$STAGE" cancelled; else report "$STAGE" failed "erreur inattendue (code $c), voir $LOG"; fi
}
trap on_exit EXIT
trap 'echo ""; echo "${Y}Installation interrompue.${N}"; exit 130' INT TERM HUP
LOG=/tmp/uhq-node-install.log
# Étape longue avec un indicateur d'attente ; le détail va dans le journal, affiché seulement en cas d'échec.
run_step() { # run_step "Libellé" commande…
  local label="$1"; shift
  "$@" >>"$LOG" 2>&1 &
  local pid=$! i=0 sp='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏' t0
  t0=$(date +%s)
  if [ -t 1 ]; then
    while kill -0 "$pid" 2>/dev/null; do
      printf '\r  %s%s%s %s… %ss ' "$Y" "${sp:i%10:1}" "$N" "$label" "$(( $(date +%s) - t0 ))"
      i=$((i + 1)); sleep 0.15
    done
    printf '\r\033[K'
  else
    echo "  → $label…"
  fi
  if ! wait "$pid"; then
    echo "  ${R}✗${N} $label : échec. Dernières lignes du journal ($LOG) :" >&2
    tail -n 15 "$LOG" | sed 's/^/      /' >&2
    fail "$label : échec."
  fi
  ok "$label ($(( $(date +%s) - t0 )) s)"
}
TTY=""
if [ -r /dev/tty ] && [ -w /dev/tty ] && [ -z "${UHQ_YES:-}" ] && (exec </dev/tty) 2>/dev/null; then TTY=/dev/tty; fi
ask() { # ask "Question" "défaut" → réponse
  local q="$1" d="$2" a=""
  if [ -n "$TTY" ]; then printf "  %s [%s] : " "$q" "$d" >/dev/tty; IFS= read -r a </dev/tty || a=""; fi
  echo "${a:-$d}"
}

echo ""
echo "${B}UHQ Node — installation${N}"
echo ""
echo "${B}1. Vérifications du serveur${N}"
report checks running

# ── Droits et système ──
[ "$(id -u)" = "0" ] || fail "Lancez ce script en root (ajoutez sudo devant bash)."
ok "droits root"
ARCH="$(uname -m)"
case "$ARCH" in x86_64|amd64|aarch64|arm64) ok "architecture $ARCH";; *) fail "Architecture $ARCH non prise en charge (x86_64 ou arm64 requis).";; esac
[ "$(uname -s)" = "Linux" ] || fail "Système non pris en charge : Linux requis."
# Outils requis : installés automatiquement s'ils manquent (apt, dnf, yum, zypper, apk, pacman).
pkg_install() {
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" >/dev/null 2>&1
  elif command -v dnf >/dev/null 2>&1; then dnf install -y -q "$@" >/dev/null 2>&1
  elif command -v yum >/dev/null 2>&1; then yum install -y -q "$@" >/dev/null 2>&1
  elif command -v zypper >/dev/null 2>&1; then zypper -nq install "$@" >/dev/null 2>&1
  elif command -v apk >/dev/null 2>&1; then apk add -q "$@" >/dev/null 2>&1
  elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm "$@" >/dev/null 2>&1
  else return 1; fi
}
MISSING=""
for bin in curl awk grep ip ss; do command -v "$bin" >/dev/null 2>&1 || MISSING="$MISSING $bin"; done
if [ -n "$MISSING" ]; then
  PKGS="ca-certificates"
  for b in $MISSING; do case "$b" in ip|ss) PKGS="$PKGS iproute2";; awk) PKGS="$PKGS gawk";; *) PKGS="$PKGS $b";; esac; done
  pkg_install $PKGS || pkg_install $(echo "$PKGS" | sed 's/iproute2/iproute/') || true
  for bin in curl awk grep; do command -v "$bin" >/dev/null 2>&1 || fail "Commande « $bin » introuvable et installation automatique impossible : installez-la puis relancez."; done
  ok "outils installés :$MISSING"
else
  ok "outils requis présents"
fi
# Modules noyau utiles (IPv6, pare-feu) : chargés si possible, sans erreur s'ils sont intégrés au noyau.
for m in ipv6 ip6_tables ip_tables; do modprobe "$m" >/dev/null 2>&1 || true; done


# ── Ressources ──
DISK_MB=$(df -Pm / 2>/dev/null | awk 'NR==2 {print $4}')
[ -n "${DISK_MB:-}" ] || DISK_MB=0
[ "$DISK_MB" -ge "$MIN_DISK_MB" ] || fail "Espace disque libre insuffisant : ${DISK_MB} Mo (minimum ${MIN_DISK_MB} Mo pour Docker et l'agent)."
ok "disque libre : $((DISK_MB / 1024)) Go"
RAM_MB=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo 2>/dev/null)
[ -n "${RAM_MB:-}" ] || RAM_MB=0
[ "$RAM_MB" -ge "$MIN_RAM_MB" ] || fail "Mémoire libre insuffisante : ${RAM_MB} Mo (minimum ${MIN_RAM_MB} Mo)."
if [ "$RAM_MB" -lt 512 ]; then warn "mémoire libre faible : ${RAM_MB} Mo (512 Mo recommandés)"; else ok "mémoire libre : ${RAM_MB} Mo"; fi

# ── Panel : DNS et HTTPS, en IPv4 puis IPv6 ──
PANEL_HOST="$(echo "$BASE" | awk -F/ '{print $3}' | sed -E 's/:[0-9]+$//; s/^\[//; s/\]$//')"
if command -v getent >/dev/null 2>&1; then
  A4="$(getent ahostsv4 "$PANEL_HOST" 2>/dev/null | awk 'NR==1 {print $1}')"
  A6="$(getent ahostsv6 "$PANEL_HOST" 2>/dev/null | awk 'NR==1 {print $1}' | grep -v '^::ffff:' || true)"
  if [ -z "$A4" ] && [ -z "$A6" ]; then fail "Le nom du panel « $PANEL_HOST » ne se résout pas (DNS). Vérifiez /etc/resolv.conf."; fi
  ok "DNS du panel : ${A4:-aucune IPv4}${A6:+ / $A6}"
fi
P4=0; P6=0
curl -4 -fsS --max-time 10 -o /dev/null "$BASE/api/agent/ping" 2>/dev/null && P4=1
curl -6 -fsS --max-time 10 -o /dev/null "$BASE/api/agent/ping" 2>/dev/null && P6=1
if [ "$P4" = 0 ] && [ "$P6" = 0 ]; then
  if ! curl -fsS --max-time 10 -o /dev/null "$BASE/api/agent/ping" 2>/dev/null; then
    HINT=""
    if [ -z "$(ip -4 route show default 2>/dev/null)" ] && [ -z "${A6:-}" ]; then
      HINT=" Ce serveur semble IPv6 seule et le panel n'a pas d'adresse IPv6 : ajoutez une IPv6 (AAAA) au domaine du panel, ou un résolveur DNS64/NAT64 sur ce serveur."
    fi
    fail "Le panel est injoignable en HTTPS ($BASE).$HINT"
  fi
fi
if [ "$P4" = 1 ] && [ "$P6" = 1 ]; then ok "panel joignable en IPv4 et en IPv6"
elif [ "$P6" = 1 ]; then ok "panel joignable en IPv6"
elif [ "$P4" = 1 ]; then ok "panel joignable en IPv4"
else ok "panel joignable"; fi

# ── Réseau : sorties publiques ──
PUB4="$(ip -4 -o addr show scope global 2>/dev/null | awk '{split($4,a,"/"); print a[1]}' | grep -Ev '^(10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)' | sort -u | tr '\n' ' ')"
PUB6="$(ip -6 -o addr show scope global 2>/dev/null | grep -v '/128 .*nodad' | awk '{print $4}' | grep -Eiv '^(f[cd]|fe8|2001:db8)' | sort -u | tr '\n' ' ')"
NAT4=""
if [ -z "$PUB4" ] && [ -n "$(ip -4 route show default 2>/dev/null)" ]; then NAT4="$(curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"; fi
if [ -n "$PUB4$NAT4" ] && [ -n "$PUB6" ]; then TYPE="dual-stack (IPv4 + IPv6)"; elif [ -n "$PUB6" ]; then TYPE="ipv6-only (IPv6 seule)"; elif [ -n "$PUB4$NAT4" ]; then TYPE="ipv4-only (IPv4 seule)"; else TYPE=""; fi
[ -n "$TYPE" ] || fail "Aucune adresse publique (IPv4 ou IPv6) sur ce serveur : la node n'aurait aucune sortie."
ok "type de node : $TYPE"
[ -n "$PUB4" ] && echo "      IPv4 : $PUB4"
[ -n "$NAT4" ] && echo "      IPv4 (derrière NAT) : $NAT4"
[ -n "$PUB6" ] && echo "      IPv6 : $PUB6 (le préfixe complet est vérifié au démarrage de l'agent)"

# ── Installation existante et ports ──
REINSTALL=0
if command -v docker >/dev/null 2>&1 && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx 'uhq-node'; then
  warn "une node UHQ est déjà installée sur ce serveur (conteneur uhq-node)"
  C="$(ask "Remplacer l'installation existante par celle-ci ? (o/n)" "o")"
  case "$C" in o|O|y|Y|oui|yes) REINSTALL=1;; *) fail "Installation annulée : la node existante est conservée.";; esac
fi
# Le port est-il tenu par l'agent UHQ (processus node, conteneur uhq-node en cours) ?
port_ours() {
  command -v ss >/dev/null 2>&1 || return 1
  docker ps --format '{{.Names}}' 2>/dev/null | grep -qx uhq-node || return 1
  ss -Hltnp "sport = :$1" 2>/dev/null | grep -q '"node"'
}
port_busy() {
  if command -v ss >/dev/null 2>&1; then ss -Hltn "sport = :$1" 2>/dev/null | grep -q .; return; fi
  if command -v netstat >/dev/null 2>&1; then netstat -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1$"; return; fi
  return 1
}

echo ""
echo "${B}2. Configuration${N}"
STAGE=config; report config running
NAME="${UHQ_NAME:-$(ask "Nom de la node" "${DEFAULT_NAME:-$(hostname)}")}"
PORT="${UHQ_PORT:-$DEFAULT_PORT}"
while :; do
  PORT="$(ask "Port du proxy" "$PORT")"
  case "$PORT" in ''|*[!0-9]*) warn "port invalide"; PORT="$DEFAULT_PORT"; [ -n "$TTY" ] || fail "Port invalide."; continue;; esac
  if [ "$PORT" -lt 1024 ] || [ "$PORT" -gt 65535 ]; then warn "le port doit être entre 1024 et 65535"; [ -n "$TTY" ] || fail "Port hors plage."; PORT="$DEFAULT_PORT"; continue; fi
  # Port déjà pris par un AUTRE service (celui de l'ancienne node sera libéré par la réinstallation).
  if port_busy "$PORT" && ! { [ "$REINSTALL" = 1 ] && port_ours "$PORT"; }; then
    warn "le port $PORT est déjà utilisé par un autre service"
    if [ -z "$TTY" ]; then
      for p in $(seq $((PORT + 1)) $((PORT + 50))); do port_busy "$p" || { PORT="$p"; break; }; done
      warn "port $PORT choisi automatiquement"; break
    fi
    PORT=$((PORT + 1)); continue
  fi
  break
done
ok "nom : $NAME — port : $PORT"
echo ""
C="$(ask "Installer maintenant ? (o/n)" "o")"
case "$C" in o|O|y|Y|oui|yes) ;; *) fail "Installation annulée.";; esac

# ── Installation ──
set -e
echo ""
echo "${B}3. Installation${N}"
: > "$LOG"
if ! command -v docker >/dev/null 2>&1; then
  STAGE=docker; report docker running
  run_step "Installation de Docker" sh -c "curl -fsSL https://get.docker.com | sh"
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker info >/dev/null 2>&1 || { echo "${R}✗ Docker est installé mais ne répond pas (systemctl status docker).${N}" >&2; exit 1; }
ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null)"
mkdir -p "$DIR/build"
chmod 700 "$DIR"
for f in agent.js Dockerfile update.sh uninstall.sh; do
  curl -fsSL "$BASE/api/agent/files/$f?t=$TOKEN" -o "$DIR/build/$f"
done
# Réinstallation : la node existante est REPRISE (même fiche, catégorie et lignes du pool) au lieu d'en créer une nouvelle.
OLD_ID="$(grep -o '"nodeId":"[a-f0-9]*"' "$DIR/agent.json" 2>/dev/null | cut -d'"' -f4 || true)"
if [ "$REINSTALL" = 1 ]; then rm -f "$DIR/agent.json"; fi
JNAME="$(printf '%s' "$NAME" | tr -d '"\\' | cut -c1-50)"
( umask 077; printf '{"base":"%s","token":"%s","name":"%s","port":%s,"replaces":"%s","mode":"%s"}' "$BASE" "$TOKEN" "$JNAME" "$PORT" "${OLD_ID:-}" "$NODE_MODE" > "$DIR/enroll.json" )
STAGE=build; report build running
run_step "Construction et démarrage de l'agent" env BUILD_DIR="$DIR/build" HOST_DATA="$DIR" sh "$DIR/build/update.sh"
STAGE=starting; report starting running
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null && ok "pare-feu ufw : port $PORT ouvert"; fi
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd --permanent --add-port="$PORT"/tcp >/dev/null && firewall-cmd --reload >/dev/null && ok "pare-feu firewalld : port $PORT ouvert"; fi
echo ""
DONE=1; report starting done
echo "${G}✅ Node « $NAME » installée.${N} Elle apparaît dans le panel d'ici quelques secondes."
echo "   Ouvrez le port TCP $PORT dans le pare-feu de votre hébergeur s'il en a un."
