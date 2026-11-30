<div align="center">

# 🖥️ UHQ Nodes Add-on

**Turn your own IPv4 / IPv6 servers into proxy exits — one command per server, managed from the panel.**

Official free add-on for [UHQ Panel OS](https://github.com/BloumeSAS/UHQ-Panel-OS) — by [Bloume SAS](https://bloume.fr)

[![Release](https://img.shields.io/github/v/release/BloumeSAS/UHQ-Addon-Nodes?color=f97316)](https://github.com/BloumeSAS/UHQ-Addon-Nodes/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-online-0ea5e9)](https://uhq-panel-os-docs.bloume.fr/en/addons/official/nodes)
[![Video](https://img.shields.io/badge/video-YouTube-red?logo=youtube)](https://youtu.be/H7gjjAf0CHA)

🇬🇧 English · [🇫🇷 Français](README.fr.md)

</div>

---

## Features

- **One-command install** — the install command is shown on the Nodes page (single use, 2 h). Pasted on the server, it checks the server, asks for the name and port, installs Docker if needed, builds the agent **on the server** and starts it. Docker manages everything (restart on boot, logs, updates).
- **Preflight checks before touching anything** — root, x86_64 / arm64, 3 GB free disk, free RAM, panel DNS and HTTPS over IPv4 **and** IPv6 (explicit message for an IPv6-only server facing an IPv4-only panel), busy ports, existing install, public IPs and node type (`dual-stack`, `ipv4-only`, `ipv6-only`).
- **Every IP of the server** — all public IPv4 (main + failover, plus extra IPv4 added to the interface automatically) and a whole **IPv6 prefix** (/48, /56 or /64): routed prefixes are used entirely, on-link prefixes through **ndppd**. Automatic IPv6 repair (router advertisements, `fe80::1` gateway).
- **One pool line per IP** in a **dedicated category**, created only when you click *Create the category* — a node's IPs never go into the shared stock. Optional **rotating lines** (new IP on every connection).
- **Professional monitoring** — online status, CPU, RAM, disk, load, connections, traffic, uptime, 24-hour charts, node type, IPv6 mode, agent logs.
- **Remote actions** — restart, stop / start the proxy, update (manual or automatic), re-read the network, regenerate IPv6, change the proxy password, uninstall.
- **Automatic addresses** — the panel (or add-on) URL the nodes call is detected from the admin's browser; overrides are optional.
- Settings in the panel (**Settings → Extensions → Nodes**), French / English, light / dark theme, included in panel backups.

## How it works

```
Customer ──► UHQ panel (port 990) ──► node proxy (port 28900, panel IPs only) ──► Internet, from the chosen IPv4 / IPv6
                     ▲
Node agent ──────────┘ heartbeat every 5 s (stats, IPs, capabilities) ◄── configuration + commands
```

1. The agent runs in a Docker container (`uhq-node`, host network) and connects **outbound** to the panel: no management port to open, only the proxy port.
2. It prepares the network on every start (IPv4, IPv6 prefix, ndppd, SMTP firewall) and sends its **capabilities** (`node_type`, `ipv4_addresses`, `ipv6_prefix`, `ipv6_mode`…) to the panel.
3. The panel engine uses the node lines like any other proxy; customers always connect to the panel (accounts, quotas, logs).

## Requirements

- UHQ Panel OS **2.17** or later
- Node server: Linux x86_64 / arm64 (Ubuntu, Debian, AlmaLinux, Rocky…), root access, outbound HTTPS to the panel, 3 GB free disk
- IPv6 (optional): a /48, /56 or /64 assigned to the server (routed is best; on-link works through ndppd)

## Installation

### Bundled (recommended)

The add-on is included in the UHQ Panel OS image: **Extensions → Nodes → Enable**. Open the **Nodes** page, copy the command and paste it on the server over SSH:

```bash
curl -fsSL "https://panel.example.com/addon-proxy/nodes/api/agent/install.sh?t=…" | sudo bash
```

When the node is online, click **Create the category** and assign it to proxy accounts. Without an interactive terminal, defaults are used (`UHQ_NAME`, `UHQ_PORT`, `UHQ_YES=1`).

### Standalone (Docker)

```bash
docker run -d --name uhq-addon-nodes -p 3111:3111 \
  -e PANEL_URL=https://panel.example.com \
  -e PANEL_API_KEY=your-panel-master-api-key \
  -v uhq-addon-nodes:/app/data \
  ghcr.io/bloumesas/uhq-addon-nodes:latest
```

## Configuration (environment)

| Variable | Description |
|---|---|
| `PORT` | Listening port (default `3111`) |
| `PANEL_URL` | Panel URL (token verification, category and pool sync) |
| `PANEL_API_KEY` | Panel **master** API key: category / pool sync, backups |
| `DB_PATH` | Data file (JSON) |
| `NODE_ENV` | `production` or `development` |

## Security

- Every admin request is verified by the panel (`/api/panel/security/me`); panel calls use the master API key.
- **Single-use install token** (2 h), exchanged for a per-node secret (only its SHA-256 fingerprint is stored). Reinstalling a node invalidates the old secret.
- The node proxy requires its credentials and, by default, only accepts the panel's public IPs; destinations to the server itself or private networks are refused.
- **Outbound SMTP blocked** (25, 465, 587, IPv4 and IPv6) in the node proxy **and** by a dedicated `iptables` / `ip6tables` chain limited to the node's IPs.
- The agent runs as a **privileged** container on the host network (required to use every IP): use a server dedicated to this purpose.

Report vulnerabilities privately — see the [UHQ Panel OS security policy](https://github.com/BloumeSAS/UHQ-Panel-OS/blob/main/SECURITY.md).

## Development

```bash
npm run install:all
cd api && npm run start:dev   # API :3111
cd web && npm run dev         # Vite dev server
npm run build                 # web app + api (agent files copied to api/dist/agent/files)
```

## 💛 Sponsors

UHQ Panel OS, its add-ons and BloumeID are free and open source. Sponsors fund test servers, hosting and development time.

<p align="center">
<a href="https://github.com/sponsors/BloumeSAS"><img src="https://uhq-panel-os-docs.bloume.fr/sponsors.svg" alt="Sponsors" width="800" /></a>
</p>

<p align="center">

[![Sponsor](https://img.shields.io/badge/Sponsor-BloumeSAS-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/BloumeSAS)

</p>

The list updates automatically from [GitHub Sponsors](https://github.com/sponsors/BloumeSAS) — see [all sponsors and tiers](https://uhq-panel-os-docs.bloume.fr/en/sponsors). Contact: sponsor@bloume.fr

## License

[MIT](LICENSE) © [Bloume SAS](https://bloume.fr)
