<div align="center">

# 🖥️ UHQ Panel OS — Nodes add-on

**Turn your own IPv4 / IPv6 servers into proxies for [UHQ Panel OS](https://github.com/BloumeSAS/UHQ-Panel-OS).**
One command installs everything on the server (Docker included); the panel then monitors and manages it remotely.

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-uhq--panel--os--docs.bloume.fr-0ea5e9)](https://uhq-panel-os-docs.bloume.fr/en/addons/official/nodes)

[Français](README.fr.md)

</div>

---

## Features

- **One-command install** — `curl … | sudo bash` installs Docker if needed, builds the agent **on the server** and starts it. Docker manages everything (restart, logs, updates).
- **Every IP of the server** — all IPv4 addresses (plus extra IPv4 you bought, added to the interface automatically) and a whole **IPv6 /64**: routed prefixes are used entirely, on-link prefixes through NDP.
- **One pool line per IP** in a **dedicated category**, created only when you click *Create the category* — a node's IPs are never mixed into the shared stock. Optional **rotating lines** (new IP on every connection).
- **Professional monitoring** — online status, CPU, RAM, disk, load, active connections, traffic, uptime, 24-hour charts, agent logs.
- **Remote actions** — restart, stop / start the proxy, re-read the network, update (manual or automatic), change the proxy password, regenerate IPv6, uninstall.
- **Secure by design** — single-use install token (2 h), per-node secret afterwards, node proxy reachable **only from the panel IPs**, credentials never shown to customers.
- **Settings in the panel** (Settings → Extensions → Nodes), French / English, light / dark theme, included in panel backups.

## How it works

```
Customer ──► UHQ panel (port 990) ──► node proxy (port 28900, panel IPs only) ──► Internet, from the chosen IPv4 / IPv6
                     ▲
Node agent ──────────┘ heartbeat every 5 s (stats, IPs) ◄── configuration + commands
```

The agent connects **outbound** to the panel: no inbound management port to open on the node, only the proxy port.

## Requirements

| | |
|---|---|
| Panel | UHQ Panel OS **2.17** or later |
| Node server | Linux x86_64 / arm64 (Ubuntu, Debian, AlmaLinux, Rocky…), root access, outbound HTTPS to the panel |
| IPv6 | A /64 assigned to the server (routed is best; on-link works through NDP) |

## Getting started

1. Panel → **Extensions → Nodes → Enable** (bundled in the panel image).
2. Open the **Nodes** page: the install command is shown right there (the panel address is detected automatically). Paste it on the server over SSH.
3. The script checks the server first (root, architecture, disk, memory, panel reachability over IPv4 / IPv6, ports, public IPs), asks for the name and port, then installs everything.
4. When the node is online, click **Create the category**: its IPs appear in **Proxy pool**. Assign the category to proxy accounts.

## Self-hosting (separate deployment)

```bash
git clone https://github.com/BloumeSAS/UHQ-Addon-Nodes
cd UHQ-Addon-Nodes
npm run install:all
cp .env.example .env     # PANEL_URL, PANEL_API_KEY (master key)
npm run build && npm start
```

Then set **Add-on URL** in Settings → Extensions → Nodes.

| Variable | Default | Role |
|---|---|---|
| `PORT` | `3111` | Listening port |
| `PANEL_URL` | `http://localhost:8000` | Panel URL (token checks, category and pool sync) |
| `PANEL_API_KEY` | — | Panel **master** API key |
| `DB_PATH` | `./nodes-data.json` | Data file |

## License

MIT — © 2026 [Bloume SAS](https://bloume.fr)
