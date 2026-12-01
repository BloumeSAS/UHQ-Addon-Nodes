#!/bin/sh
# UHQ Node — (re)construit l'image de l'agent puis remplace le conteneur. Utilisé à l'installation (sur l'hôte) et pour les
# mises à jour (dans un conteneur auxiliaire docker:cli). L'ancien conteneur n'est retiré QU'APRÈS une construction réussie.
set -e
BUILD_DIR="${BUILD_DIR:-/data/build}"
HOST_DATA="${HOST_DATA:-/opt/uhq-node}"
cd "$BUILD_DIR"
docker build -q -t uhq-node-agent:latest . >/dev/null
docker stop -t 300 uhq-node >/dev/null 2>&1 || true
docker rm -f uhq-node >/dev/null 2>&1 || true
OSREL=""
[ -f /etc/os-release ] && OSREL="-v /etc/os-release:/host-os-release:ro"
docker run -d --name uhq-node \
  --restart unless-stopped \
  --stop-timeout 300 \
  --network host \
  --pid host \
  --privileged \
  --log-opt max-size=10m --log-opt max-file=3 \
  -e HOST_DATA="$HOST_DATA" \
  -v "$HOST_DATA":/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  $OSREL \
  uhq-node-agent:latest >/dev/null
docker image prune -f >/dev/null 2>&1 || true
echo "uhq-node : agent démarré."
