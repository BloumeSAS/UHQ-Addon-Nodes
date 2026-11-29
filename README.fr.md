<div align="center">

# 🖥️ UHQ Panel OS — Addon Nodes

**Transformez vos propres serveurs IPv4 / IPv6 en proxies pour [UHQ Panel OS](https://github.com/BloumeSAS/UHQ-Panel-OS).**
Une commande installe tout sur le serveur (Docker compris) ; le panel le supervise et le pilote ensuite à distance.

[![Licence : MIT](https://img.shields.io/badge/Licence-MIT-green.svg)](LICENSE)
[![Docs](https://img.shields.io/badge/docs-uhq--panel--os--docs.bloume.fr-0ea5e9)](https://uhq-panel-os-docs.bloume.fr/addons/official/nodes)

[English](README.md)

</div>

---

## Fonctionnalités

- **Installation en une commande** — `curl … | sudo bash` installe Docker si besoin, construit l'agent **sur le serveur** et le démarre. Docker gère tout (redémarrage, journaux, mises à jour).
- **Toutes les IP du serveur** — toutes les IPv4 (plus les IPv4 achetées en supplément, ajoutées à l'interface automatiquement) et un **/64 IPv6** entier : un préfixe routé est utilisé en totalité, un préfixe « sur le lien » via NDP.
- **Une ligne du pool par IP** dans une **catégorie dédiée**, créée seulement quand vous cliquez sur *Créer la catégorie* — les IP d'une node ne se mélangent jamais au stock partagé. **Lignes rotatives** en option (nouvelle IP à chaque connexion).
- **Supervision professionnelle** — état, CPU, RAM, disque, charge, connexions actives, trafic, durée de fonctionnement, graphiques sur 24 h, journaux de l'agent.
- **Actions à distance** — redémarrer, arrêter / démarrer le proxy, relire le réseau, mettre à jour (à la main ou automatiquement), changer le mot de passe du proxy, régénérer les IPv6, désinstaller.
- **Sécurisé** — jeton d'installation à usage unique (2 h), secret propre à chaque node ensuite, proxy de la node joignable **uniquement depuis les IP du panel**, identifiants jamais montrés aux clients.
- **Réglages dans le panel** (Paramètres → Extensions → Nodes), français / anglais, thème clair / sombre, inclus dans les sauvegardes du panel.

## Fonctionnement

```
Client ──► panel UHQ (port 990) ──► proxy de la node (port 28900, IP du panel seulement) ──► Internet, depuis l'IPv4 / IPv6 choisie
                    ▲
Agent de la node ───┘ battement toutes les 5 s (stats, IP) ◄── configuration + commandes
```

L'agent se connecte **vers** le panel : aucun port d'administration à ouvrir sur la node, seulement le port du proxy.

## Prérequis

| | |
|---|---|
| Panel | UHQ Panel OS **2.17** ou plus récent |
| Serveur de la node | Linux x86_64 / arm64 (Ubuntu, Debian, AlmaLinux, Rocky…), accès root, HTTPS sortant vers le panel |
| IPv6 | Un /64 attribué au serveur (routé de préférence ; « sur le lien » fonctionne via NDP) |

## Démarrage

1. Panel → **Extensions → Nodes → Activer** (embarqué dans l'image du panel).
2. Ouvrez la page **Nodes** : la commande d'installation y est affichée (l'adresse du panel est détectée automatiquement). Collez-la sur le serveur en SSH.
3. Le script vérifie d'abord le serveur (root, architecture, disque, mémoire, accès au panel en IPv4 / IPv6, ports, IP publiques), demande le nom et le port, puis installe tout.
4. Quand la node est en ligne, cliquez sur **Créer la catégorie** : ses IP apparaissent dans **Pool de proxies**. Attribuez la catégorie aux comptes proxy.

## Auto-hébergement (déploiement séparé)

```bash
git clone https://github.com/BloumeSAS/UHQ-Addon-Nodes
cd UHQ-Addon-Nodes
npm run install:all
cp .env.example .env     # PANEL_URL, PANEL_API_KEY (clé maître)
npm run build && npm start
```

Renseignez ensuite **URL de l'addon** dans Paramètres → Extensions → Nodes.

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3111` | Port d'écoute |
| `PANEL_URL` | `http://localhost:8000` | URL du panel (vérification des jetons, catégorie et pool) |
| `PANEL_API_KEY` | — | Clé API **maître** du panel |
| `DB_PATH` | `./nodes-data.json` | Fichier de données |

## Licence

MIT — © 2026 [Bloume SAS](https://bloume.fr)
