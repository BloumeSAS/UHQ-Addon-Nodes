# UHQ Node Agent — construit SUR la node par le script d'installation (aucun registre d'images nécessaire).
FROM node:20-alpine
RUN apk add --no-cache iproute2 tini
WORKDIR /app
COPY agent.js ./
ENV NODE_ENV=production
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "agent.js"]
