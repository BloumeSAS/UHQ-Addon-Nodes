# ─── UHQ Node — script d'installation (les variables BASE, TOKEN, DEFAULT_PORT, DEFAULT_NAME, MODE sont ajoutées au-dessus) ───
# Vérifications préalables AVANT toute modification du système, puis questions (si un terminal est disponible), puis installation.
# Sans terminal (installation automatisée) : valeurs par défaut, ou variables UHQ_NAME, UHQ_PORT, UHQ_YES=1.
set -uo pipefail
DIR=/opt/uhq-node
MIN_DISK_MB=3072
MIN_RAM_MB=256

if [ -t 1 ]; then R=$'\e[31m'; G=$'\e[32m'; Y=$'\e[33m'; B=$'\e[1m'; N=$'\e[0m'; else R=; G=; Y=; B=; N=; fi
ok()   { echo "  ${G}✓${N} $*"; }
warn() { echo "  ${Y}!${N} $*"; }
fail() { echo ""; echo "${R}✗ $*${N}" >&2; echo "  Rien n'a été modifié sur ce serveur." >&2; exit 1; }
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

# ── Droits et système ──
[ "$(id -u)" = "0" ] || fail "Lancez ce script en root (ajoutez sudo devant bash)."
ok "droits root"
ARCH="$(uname -m)"
case "$ARCH" in x86_64|amd64|aarch64|arm64) ok "architecture $ARCH";; *) fail "Architecture $ARCH non prise en charge (x86_64 ou arm64 requis).";; esac
[ "$(uname -s)" = "Linux" ] || fail "Système non pris en charge : Linux requis."
for bin in curl awk grep; do command -v "$bin" >/dev/null 2>&1 || fail "Commande « $bin » introuvable : installez-la puis relancez."; done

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
ok "panel joignable$([ "$P4" = 1 ] && echo ' en IPv4')$([ "$P6" = 1 ] && echo ' en IPv6')"

# ── Réseau : sorties publiques ──
PUB4="$(ip -4 -o addr show scope global 2>/dev/null | awk '{split($4,a,"/"); print a[1]}' | grep -Ev '^(10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)' | sort -u | tr '\n' ' ')"
PUB6="$(ip -6 -o addr show scope global 2>/dev/null | awk '{print $4}' | grep -Eiv '^(f[cd]|fe8|2001:db8)' | sort -u | tr '\n' ' ')"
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
if ! command -v docker >/dev/null 2>&1; then
  echo "  → installation de Docker…"
  curl -fsSL https://get.docker.com | sh >/dev/null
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
( umask 077; printf '{"base":"%s","token":"%s","name":"%s","port":%s,"replaces":"%s"}' "$BASE" "$TOKEN" "$JNAME" "$PORT" "${OLD_ID:-}" > "$DIR/enroll.json" )
echo "  → construction et démarrage de l'agent…"
BUILD_DIR="$DIR/build" HOST_DATA="$DIR" sh "$DIR/build/update.sh" >/dev/null
ok "agent démarré (conteneur uhq-node)"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null && ok "pare-feu ufw : port $PORT ouvert"; fi
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then firewall-cmd --permanent --add-port="$PORT"/tcp >/dev/null && firewall-cmd --reload >/dev/null && ok "pare-feu firewalld : port $PORT ouvert"; fi
echo ""
echo "${G}✅ Node « $NAME » installée.${N} Elle apparaît dans le panel d'ici quelques secondes."
echo "   Ouvrez le port TCP $PORT dans le pare-feu de votre hébergeur s'il en a un."
