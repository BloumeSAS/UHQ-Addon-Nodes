<div align="center">

# 🖥️ UHQ Nodes — addon Nodes

**Transformez vos propres serveurs IPv4 / IPv6 en sorties de proxy — une commande par serveur, pilotés depuis le panel.**

Addon officiel gratuit pour [UHQ Panel OS](https://github.com/BloumeSAS/UHQ-Panel-OS) — par [Bloume SAS](https://bloume.fr)

[![Release](https://img.shields.io/github/v/release/BloumeSAS/UHQ-Addon-Nodes?color=f97316)](https://github.com/BloumeSAS/UHQ-Addon-Nodes/releases/latest)
[![Licence : MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-en%20ligne-0ea5e9)](https://uhq-panel-os-docs.bloume.fr/addons/official/nodes)
[![Vidéo](https://img.shields.io/badge/vid%C3%A9o-YouTube-red?logo=youtube)](https://youtu.be/H7gjjAf0CHA)

[🇬🇧 English](README.md) · 🇫🇷 Français

</div>

---

## Fonctionnalités

- **Installation en une commande** — la commande est affichée sur la page Nodes (usage unique, 2 h). Collée sur le serveur, elle vérifie le serveur, demande le nom et le port, installe Docker si besoin, construit l'agent **sur le serveur** et le démarre. Docker gère tout (redémarrage au boot, journaux, mises à jour).
- **Vérifications avant toute modification** — root, x86_64 / arm64, 3 Go de disque libres, mémoire libre, DNS et HTTPS du panel en IPv4 **et** IPv6 (message dédié pour un serveur IPv6 seule face à un panel IPv4 seule), ports occupés, installation existante, IP publiques et type de node (`dual-stack`, `ipv4-only`, `ipv6-only`).
- **Toutes les IP du serveur** — toutes les IPv4 publiques (principale + failover, plus les IPv4 supplémentaires ajoutées automatiquement à l'interface) et un **préfixe IPv6** entier (/48, /56 ou /64) : un préfixe routé est utilisé en totalité, un préfixe « sur le lien » via **ndppd**. Réparation automatique de l'IPv6 (annonces de routeur, passerelle `fe80::1`).
- **Une ligne du pool par IP** dans une **catégorie dédiée**, créée seulement quand vous cliquez sur *Créer la catégorie* — les IP d'une node ne vont jamais dans le stock partagé. **Lignes rotatives** en option (nouvelle IP à chaque connexion).
- **Supervision professionnelle** — état, CPU, RAM, disque, charge, connexions, trafic, durée de fonctionnement, graphiques sur 24 h, type de node, mode IPv6, journaux de l'agent.
- **Actions à distance** — redémarrer, arrêter / démarrer le proxy, mettre à jour (à la main ou automatiquement), relire le réseau, régénérer les IPv6, changer le mot de passe du proxy, désinstaller.
- **Adresses automatiques** — l'URL du panel (ou de l'addon) appelée par les nodes est détectée depuis le navigateur de l'administrateur ; la remplacer est facultatif.
- Réglages dans le panel (**Paramètres → Extensions → Nodes**), français / anglais, thème clair / sombre, inclus dans les sauvegardes du panel.

## Fonctionnement

```
Client ──► panel UHQ (port 990) ──► proxy de la node (port 28900, IP du panel seulement) ──► Internet, depuis l'IPv4 / IPv6 choisie
                    ▲
Agent de la node ───┘ battement toutes les 5 s (stats, IP, capacités) ◄── configuration + commandes
```

1. L'agent tourne dans un conteneur Docker (`uhq-node`, réseau de l'hôte) et se connecte **vers** le panel : aucun port d'administration à ouvrir, seulement le port du proxy.
2. Il prépare le réseau à chaque démarrage (IPv4, préfixe IPv6, ndppd, pare-feu SMTP) et envoie ses **capacités** (`node_type`, `ipv4_addresses`, `ipv6_prefix`, `ipv6_mode`…) au panel.
3. Le moteur du panel utilise les lignes de la node comme n'importe quel proxy ; les clients se connectent toujours au panel (comptes, quotas, journaux).

## Prérequis

- UHQ Panel OS **2.17** ou plus récent
- Serveur de la node : Linux x86_64 / arm64 (Ubuntu, Debian, AlmaLinux, Rocky…), accès root, HTTPS sortant vers le panel, 3 Go de disque libres
- IPv6 (facultatif) : un /48, /56 ou /64 attribué au serveur (routé de préférence ; « sur le lien » fonctionne via ndppd)

## Installation

### Embarqué (recommandé)

L'addon est inclus dans l'image d'UHQ Panel OS : **Extensions → Nodes → Activer**. Ouvrez la page **Nodes**, copiez la commande et collez-la sur le serveur en SSH :

```bash
curl -fsSL "https://panel.exemple.fr/addon-proxy/nodes/api/agent/install.sh?t=…" | sudo bash
```

Quand la node est en ligne, cliquez sur **Créer la catégorie** et attribuez-la aux comptes proxy. Sans terminal interactif, les valeurs par défaut sont utilisées (`UHQ_NAME`, `UHQ_PORT`, `UHQ_YES=1`).

### Séparé (Docker)

```bash
docker run -d --name uhq-addon-nodes -p 3111:3111 \
  -e PANEL_URL=https://panel.exemple.fr \
  -e PANEL_API_KEY=votre-cle-api-maitre-du-panel \
  -v uhq-addon-nodes:/app/data \
  ghcr.io/bloumesas/uhq-addon-nodes:latest
```

## Configuration (environnement)

| Variable | Description |
|---|---|
| `PORT` | Port d'écoute (défaut `3111`) |
| `PANEL_URL` | URL du panel (vérification des jetons, catégorie et pool) |
| `PANEL_API_KEY` | Clé API **maître** du panel : catégorie / pool, sauvegardes |
| `DB_PATH` | Fichier de données (JSON) |
| `NODE_ENV` | `production` ou `development` |

## Sécurité

- Chaque requête d'administration est vérifiée par le panel (`/api/panel/security/me`) ; les appels au panel utilisent la clé API maître.
- **Jeton d'installation à usage unique** (2 h), échangé contre un secret propre à la node (seule son empreinte SHA-256 est stockée). Réinstaller une node invalide l'ancien secret.
- Le proxy de la node exige ses identifiants et, par défaut, n'accepte que les IP publiques du panel ; les destinations vers le serveur lui-même ou un réseau privé sont refusées.
- **SMTP sortant bloqué** (25, 465, 587, IPv4 et IPv6) dans le proxy de la node **et** par une chaîne `iptables` / `ip6tables` dédiée, limitée aux IP de la node.
- L'agent tourne en conteneur **privilégié** sur le réseau de l'hôte (nécessaire pour utiliser toutes les IP) : utilisez un serveur dédié à cet usage.

Signalez une faille en privé — voir la [politique de sécurité d'UHQ Panel OS](https://github.com/BloumeSAS/UHQ-Panel-OS/blob/main/SECURITY.md).

## Développement

```bash
npm run install:all
cd api && npm run start:dev   # API :3111
cd web && npm run dev         # serveur Vite
npm run build                 # web + api (fichiers de l'agent copiés dans api/dist/agent/files)
```

## 💛 Sponsors

UHQ Panel OS, ses extensions et BloumeID sont gratuits et open source. Les sponsors financent les serveurs de test, l'hébergement et le temps de développement.

<p align="center">
<a href="https://github.com/sponsors/BloumeSAS"><img src="https://uhq-panel-os-docs.bloume.fr/sponsors.svg" alt="Sponsors" width="800" /></a>
</p>

<p align="center">

[![Sponsor](https://img.shields.io/badge/Sponsor-BloumeSAS-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/BloumeSAS)

</p>

La liste se met à jour automatiquement depuis [GitHub Sponsors](https://github.com/sponsors/BloumeSAS) — voir [tous les sponsors et paliers](https://uhq-panel-os-docs.bloume.fr/sponsors). Contact : sponsor@bloume.fr

## Licence

[MIT](LICENSE) © [Bloume SAS](https://bloume.fr)
