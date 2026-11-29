#!/bin/sh
# UHQ Node — désinstallation complète (lancée par l'agent dans un conteneur auxiliaire) : conteneur, image, données.
docker rm -f uhq-node >/dev/null 2>&1 || true
docker rmi -f uhq-node-agent:latest >/dev/null 2>&1 || true
rm -rf /data/build /data/agent.json /data/enroll.json
echo "uhq-node : désinstallé."
