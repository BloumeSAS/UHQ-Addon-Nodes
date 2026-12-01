# UHQ Node Agent — construit SUR la node par le script d'installation (aucun registre d'images nécessaire).
# Debian (et non Alpine) : ndppd est disponible directement via apt (préfixes IPv6 « sur le lien »).
FROM node:20-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2 iptables ndppd tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY agent.js ./
ENV NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "agent.js"]
