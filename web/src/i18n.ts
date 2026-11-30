import { useCallback } from 'react';
import { useAddon } from './context';

type Dict = Record<string, string>;

const fr: Dict = {
  'ui.retry': 'Réessayer', 'ui.cancel': 'Annuler', 'ui.confirm': 'Confirmer', 'ui.close': 'Fermer', 'ui.prev': 'Précédent', 'ui.next': 'Suivant',
  'ui.pageOf': 'Page {page} / {pages} — {total} résultats', 'ui.copy': 'Copier', 'ui.copied': 'Copié', 'ui.refresh': 'Actualiser', 'ui.loading': 'Chargement…',
  noToken: 'Connexion requise', noTokenText: 'Ouvrez cette page depuis le panel.', noAdmin: 'Accès réservé aux administrateurs', noAdminText: 'Cette page est réservée aux administrateurs.',
  save: 'Enregistrer', search: 'Rechercher…',

  joinText: 'Collez cette commande en SSH sur le serveur (root ou sudo). Le script vérifie d’abord le serveur (droits, architecture, disque, mémoire, accès au panel, ports, adresses IP), vous demande le nom et le port, puis installe tout automatiquement. La node apparaît ici dès qu’elle est connectée.',
  joinExpires: 'Usage unique, valable jusqu’à {time} ; une nouvelle commande apparaît après chaque installation.', joinSteps: 'Sans terminal interactif, les valeurs par défaut sont utilisées (variables UHQ_NAME, UHQ_PORT, UHQ_YES=1).', joinRenew: 'Nouvelle commande',
  title: 'Nodes', sub: 'Vos serveurs IPv4 / IPv6 transformés en proxies : installation en une commande, supervision et gestion à distance.',
  add: 'Ajouter une node', settingsHint: 'Réglages globaux : Paramètres → Extensions → Nodes (dans le panel).',
  notConfigured: 'Adresse du panel pas encore détectée : rechargez cette page depuis le panel.',
  emptyTitle: 'Aucune node', emptyText: "Ajoutez un serveur : une commande à coller sur le VPS installe tout (Docker compris) et le relie au panel.",
  stNodes: 'Nodes en ligne', stIps: 'IP disponibles', stConns: 'Connexions actives', stTraffic: 'Trafic (depuis le démarrage)',
  'status.online': 'En ligne', 'status.offline': 'Hors ligne', 'status.pending': 'En attente d’installation',
  proxyOff: 'Proxy arrêté', updateAvail: 'Mise à jour {v}', upToDate: 'À jour',
  cpu: 'CPU', ram: 'RAM', disk: 'Disque', conns: 'Connexions', traffic: 'Trafic', uptime: 'Allumée depuis', lastSeen: 'Dernier contact', version: 'Agent',
  ipv4: 'IPv4', ipv6: 'IPv6', 'v6.routed': 'IPv6 routé (/64 complet)', 'v6.ndp': 'IPv6 via NDP (adresses listées)', 'v6.failed': 'IPv6 inutilisable', 'v6.none': 'Pas d’IPv6',
  category: 'Catégorie', noCategory: 'Aucune catégorie : ses IP ne sont utilisées nulle part.', createCategory: 'Créer la catégorie',
  categoryCreated: 'Catégorie « {name} » créée : les IP de la node apparaissent dans Pool de proxies.',
  syncOk: 'Pool : {msg}', syncErr: 'Pool : {msg}',
  'a.details': 'Détails', 'a.restart': 'Redémarrer', 'a.stop': 'Arrêter le proxy', 'a.start': 'Démarrer le proxy', 'a.update': 'Mettre à jour',
  'a.resync': 'Relire le réseau', 'a.reinstall': 'Commande d’installation', 'a.delete': 'Supprimer', 'a.sync': 'Resynchroniser le pool',
  'a.regenerate-ipv6': 'Régénérer les IPv6', 'a.rotate-credentials': 'Changer le mot de passe du proxy',
  'c.restart': 'Redémarrer la node ?', 'c.restartText': 'Le conteneur de l’agent redémarre (quelques secondes) : les connexions en cours sont coupées.',
  'c.update': 'Mettre à jour la node ?', 'c.updateText': 'L’agent est reconstruit sur le serveur puis remplacé (environ 30 s à 2 min). Les connexions en cours sont coupées.',
  'c.stop': 'Arrêter le proxy ?', 'c.stopText': 'La node reste connectée au panel mais n’accepte plus de connexions ; ses IP ne sont plus utilisées.',
  'c.rotate': 'Changer le mot de passe ?', 'c.rotateText': 'Les lignes du pool sont mises à jour automatiquement.',
  'c.regen': 'Régénérer les adresses IPv6 ?', 'c.regenText': 'De nouvelles adresses remplacent les actuelles dans le pool.',
  'c.delete': 'Supprimer la node « {name} » ?', 'c.deleteText': 'Ses IP sont retirées du pool.', 'c.uninstall': 'Désinstaller aussi l’agent du serveur (conteneur et image Docker)',
  'c.deleteCategory': 'Supprimer aussi sa catégorie (si elle ne contient rien d’autre et qu’aucun compte ne l’utilise)',
  done: 'Fait', sent: 'Commande envoyée', queued: 'Commande en attente',

  addTitle: 'Ajouter une node', name: 'Nom', namePh: 'ex. Datalix FR-1', port: 'Port du proxy', portHint: 'Port TCP ouvert sur le serveur (1024 à 65535).',
  ipv6Count: 'Adresses IPv6 listées', ipv6CountHint: 'Une ligne du pool par adresse (0 à 50 000). En /64 routé, la ligne rotative utilise en plus tout le préfixe.',
  ipv4Extra: 'IPv4 supplémentaires', ipv4ExtraHint: 'IP achetées en plus chez l’hébergeur, une par ligne : ajoutées automatiquement à l’interface.',
  ipv6Prefix: 'Préfixe IPv6 (facultatif)', ipv6PrefixHint: 'Détecté automatiquement (/48 à /64). À renseigner si l’hébergeur route un préfixe différent de celui du serveur.',
  ipv6Enabled: 'Utiliser l’IPv6', rotation: 'Lignes rotatives', rotationHint: 'chaque connexion sort par une autre IP, lignes par IP comprises (une IP utilisée est remplacée par la suivante) + une ligne rotative IPv4 et IPv6.', ipv4Lines: 'Exclure les IPv4', ipv4LinesHint: 'activé : la ou les IPv4 de la node ne sont pas ajoutées au pool (IPv6 seulement).', updating: 'Mise à jour en cours…', configuring: 'Configuration réseau…', useShared: 'Catégorie commune « {name} »', sharedUsed: 'Node ajoutée à la catégorie commune « {name} ».',
  host: 'Hôte public (facultatif)', hostHint: 'Détecté automatiquement (IPv4 publique du serveur). Un nom de domaine peut être utilisé.',
  create: 'Créer et obtenir la commande',
  installTitle: 'Installer la node', installStep1: 'Connectez-vous en SSH au serveur (Ubuntu, Debian, AlmaLinux, Rocky… en root ou avec sudo).',
  installStep2: 'Collez cette commande : elle installe Docker si besoin, construit l’agent et le démarre.', installStep3: 'La node apparaît en ligne ici dès qu’elle est connectée.',
  installExpires: 'Commande à usage unique, valable jusqu’à {time}.', installWaiting: 'En attente de la connexion de la node…', installDone: 'Node connectée !',
  installFirewall: 'Ouvrez le port TCP {port} dans le pare-feu de l’hébergeur s’il en a un (le script ouvre ufw / firewalld automatiquement).',
  installReinstall: 'Utilisez cette commande pour réinstaller la node (nouveau serveur, réinstallation) : l’ancienne installation cessera de fonctionner.',

  tabOverview: 'Aperçu', tabIps: 'Adresses IP', tabConfig: 'Configuration', tabLogs: 'Journaux', tabAccess: 'Connexion',
  chartCpu: 'CPU (%)', chartMem: 'RAM (%)', chartConns: 'Connexions par minute', chartTraffic: 'Débit (Mo/min)', noHistory: 'Pas encore d’historique.',
  system: 'Système', hostname: 'Nom d’hôte', os: 'Système', kernel: 'Noyau', arch: 'Architecture', cpus: 'Cœurs', load: 'Charge', iface: 'Interface',
  publicIpv4: 'IPv4 publique', publicIpv6: 'IPv6', prefix: 'Préfixe IPv6', refused: 'Refusées', errors: 'Erreurs',
  ipsHint: 'Chaque IP est une ligne de la catégorie de la node dans Pool de proxies. Nom d’utilisateur = sortie par cette IP.',
  egress: 'IP de sortie', username: 'Identifiant', rotating: 'rotative', noIps: 'Aucune IP pour le moment (la node n’a pas encore envoyé son réseau).',
  accessHint: 'Identifiants du proxy de la node. Le panel les utilise pour vous : vos clients se connectent au panel, jamais directement à la node.',
  accessRestricted: 'Le proxy de la node n’accepte que les connexions venant du panel (réglage « Réservé au panel »).',
  user: 'Utilisateur', pass: 'Mot de passe', example: 'Exemple (sortie par une IP précise)', formats: 'Formats : {u} (IPv4 au hasard), {u}-v4, {u}-v6 (IPv6 au hasard), {u}-ip-<ip>',
  'type.dual-stack': 'IPv4 + IPv6', 'type.ipv4-only': 'IPv4 seule', 'type.ipv6-only': 'IPv6 seule', 'type.none': 'Aucune sortie',
  nodeType: 'Type', gateway: 'Passerelle IPv6', smtp: 'SMTP sortant', smtpBoth: 'Bloqué (proxy + pare-feu)', smtpApp: 'Bloqué (proxy)', v6repaired: 'réparée',
  v6failedHint: 'IPv6 inutilisable : aucune adresse du préfixe {p} ne sort. Vérifiez que le préfixe est bien attribué et routé vers ce serveur (panneau de l’hébergeur), puis « Relire le réseau ».',
  'a.diagnose': 'Diagnostic réseau',
  instRunning: 'Installation en cours', instFailed: 'Installation échouée', instUnknown: 'Nouveau serveur', instSince: 'Démarrée {ago}',
  'step.checks': 'Vérifications du serveur', 'step.config': 'Configuration (nom, port)', 'step.docker': 'Installation de Docker', 'step.build': 'Construction de l’agent', 'step.starting': 'Démarrage et connexion',
  v6filteredHint: 'IPv6 bloquée par l’hébergeur : seule l’adresse principale sort, toute autre adresse du préfixe {p} est filtrée (anti-usurpation). Demandez à l’hébergeur de router le préfixe vers ce serveur ou de lever le filtrage IPv6 ; l’agent réessaie seul toutes les 30 min.',
  v6noneHint: 'Aucune sortie IPv6, même avec l’adresse principale : la connectivité IPv6 du serveur est à vérifier chez l’hébergeur.',
  results: 'Dernières commandes', noLogs: 'Aucun journal.', saved: 'Enregistré',
  wPending: 'Installation en attente', wNodes: '{on}/{all} nodes en ligne', wIps: '{n} IP',
};

const en: Dict = {
  'ui.retry': 'Retry', 'ui.cancel': 'Cancel', 'ui.confirm': 'Confirm', 'ui.close': 'Close', 'ui.prev': 'Previous', 'ui.next': 'Next',
  'ui.pageOf': 'Page {page} / {pages} — {total} results', 'ui.copy': 'Copy', 'ui.copied': 'Copied', 'ui.refresh': 'Refresh', 'ui.loading': 'Loading…',
  noToken: 'Sign-in required', noTokenText: 'Open this page from the panel.', noAdmin: 'Administrators only', noAdminText: 'This page is reserved to administrators.',
  save: 'Save', search: 'Search…',

  joinText: 'Paste this command over SSH on the server (root or sudo). The script first checks the server (rights, architecture, disk, memory, panel access, ports, IP addresses), asks for the name and port, then installs everything automatically. The node shows up here as soon as it is connected.',
  joinExpires: 'Single use, valid until {time}; a new command appears after each install.', joinSteps: 'Without an interactive terminal, defaults are used (UHQ_NAME, UHQ_PORT, UHQ_YES=1 variables).', joinRenew: 'New command',
  title: 'Nodes', sub: 'Your IPv4 / IPv6 servers turned into proxies: one-command install, monitoring and remote management.',
  add: 'Add a node', settingsHint: 'Global settings: Settings → Extensions → Nodes (in the panel).',
  notConfigured: 'Panel address not detected yet: reload this page from the panel.',
  emptyTitle: 'No node yet', emptyText: 'Add a server: one command pasted on the VPS installs everything (Docker included) and links it to the panel.',
  stNodes: 'Nodes online', stIps: 'Available IPs', stConns: 'Active connections', stTraffic: 'Traffic (since start)',
  'status.online': 'Online', 'status.offline': 'Offline', 'status.pending': 'Waiting for install',
  proxyOff: 'Proxy stopped', updateAvail: 'Update {v}', upToDate: 'Up to date',
  cpu: 'CPU', ram: 'RAM', disk: 'Disk', conns: 'Connections', traffic: 'Traffic', uptime: 'Up for', lastSeen: 'Last seen', version: 'Agent',
  ipv4: 'IPv4', ipv6: 'IPv6', 'v6.routed': 'Routed IPv6 (full /64)', 'v6.ndp': 'IPv6 via NDP (listed addresses)', 'v6.failed': 'IPv6 unusable', 'v6.none': 'No IPv6',
  category: 'Category', noCategory: 'No category: its IPs are not used anywhere.', createCategory: 'Create the category',
  categoryCreated: 'Category "{name}" created: the node IPs appear in Proxy pool.',
  syncOk: 'Pool: {msg}', syncErr: 'Pool: {msg}',
  'a.details': 'Details', 'a.restart': 'Restart', 'a.stop': 'Stop the proxy', 'a.start': 'Start the proxy', 'a.update': 'Update',
  'a.resync': 'Re-read network', 'a.reinstall': 'Install command', 'a.delete': 'Delete', 'a.sync': 'Resync the pool',
  'a.regenerate-ipv6': 'Regenerate IPv6', 'a.rotate-credentials': 'Change proxy password',
  'c.restart': 'Restart the node?', 'c.restartText': 'The agent container restarts (a few seconds): ongoing connections are cut.',
  'c.update': 'Update the node?', 'c.updateText': 'The agent is rebuilt on the server then replaced (about 30 s to 2 min). Ongoing connections are cut.',
  'c.stop': 'Stop the proxy?', 'c.stopText': 'The node stays connected to the panel but no longer accepts connections; its IPs are no longer used.',
  'c.rotate': 'Change the password?', 'c.rotateText': 'Pool lines are updated automatically.',
  'c.regen': 'Regenerate IPv6 addresses?', 'c.regenText': 'New addresses replace the current ones in the pool.',
  'c.delete': 'Delete node "{name}"?', 'c.deleteText': 'Its IPs are removed from the pool.', 'c.uninstall': 'Also uninstall the agent from the server (Docker container and image)',
  'c.deleteCategory': 'Also delete its category (if it holds nothing else and no account uses it)',
  done: 'Done', sent: 'Command sent', queued: 'Command queued',

  addTitle: 'Add a node', name: 'Name', namePh: 'e.g. Datalix FR-1', port: 'Proxy port', portHint: 'TCP port open on the server (1024 to 65535).',
  ipv6Count: 'Listed IPv6 addresses', ipv6CountHint: 'One pool line per address (0 to 50,000). With a routed /64, the rotating line also uses the whole prefix.',
  ipv4Extra: 'Extra IPv4', ipv4ExtraHint: 'IPs bought from the host, one per line: added to the interface automatically.',
  ipv6Prefix: 'IPv6 prefix (optional)', ipv6PrefixHint: 'Detected automatically (/48 to /64). Fill in if the host routes a prefix different from the server’s.',
  ipv6Enabled: 'Use IPv6', rotation: 'Rotating lines', rotationHint: 'every connection leaves through another IP, per-IP lines included (a used IP is replaced by the next one) + an IPv4 and an IPv6 rotating line.', ipv4Lines: 'Exclude IPv4', ipv4LinesHint: 'on: the node IPv4 address(es) are not added to the pool (IPv6 only).', updating: 'Updating…', configuring: 'Configuring network…', useShared: 'Shared category "{name}"', sharedUsed: 'Node added to the shared category "{name}".',
  host: 'Public host (optional)', hostHint: 'Detected automatically (server public IPv4). A domain name can be used.',
  create: 'Create and get the command',
  installTitle: 'Install the node', installStep1: 'SSH into the server (Ubuntu, Debian, AlmaLinux, Rocky… as root or with sudo).',
  installStep2: 'Paste this command: it installs Docker if needed, builds the agent and starts it.', installStep3: 'The node shows up online here as soon as it is connected.',
  installExpires: 'Single-use command, valid until {time}.', installWaiting: 'Waiting for the node to connect…', installDone: 'Node connected!',
  installFirewall: 'Open TCP port {port} in the host’s firewall if it has one (the script opens ufw / firewalld automatically).',
  installReinstall: 'Use this command to reinstall the node (new server, reinstall): the old installation stops working.',

  tabOverview: 'Overview', tabIps: 'IP addresses', tabConfig: 'Configuration', tabLogs: 'Logs', tabAccess: 'Access',
  chartCpu: 'CPU (%)', chartMem: 'RAM (%)', chartConns: 'Connections per minute', chartTraffic: 'Throughput (MB/min)', noHistory: 'No history yet.',
  system: 'System', hostname: 'Hostname', os: 'OS', kernel: 'Kernel', arch: 'Architecture', cpus: 'Cores', load: 'Load', iface: 'Interface',
  publicIpv4: 'Public IPv4', publicIpv6: 'IPv6', prefix: 'IPv6 prefix', refused: 'Refused', errors: 'Errors',
  ipsHint: 'Each IP is a line of the node category in Proxy pool. Username = exit through this IP.',
  egress: 'Exit IP', username: 'Username', rotating: 'rotating', noIps: 'No IP yet (the node has not sent its network yet).',
  accessHint: 'Node proxy credentials. The panel uses them for you: your customers connect to the panel, never directly to the node.',
  accessRestricted: 'The node proxy only accepts connections from the panel ("Panel only" setting).',
  user: 'User', pass: 'Password', example: 'Example (exit through a given IP)', formats: 'Formats: {u} (random IPv4), {u}-v4, {u}-v6 (random IPv6), {u}-ip-<ip>',
  'type.dual-stack': 'IPv4 + IPv6', 'type.ipv4-only': 'IPv4 only', 'type.ipv6-only': 'IPv6 only', 'type.none': 'No exit',
  nodeType: 'Type', gateway: 'IPv6 gateway', smtp: 'Outbound SMTP', smtpBoth: 'Blocked (proxy + firewall)', smtpApp: 'Blocked (proxy)', v6repaired: 'repaired',
  v6failedHint: 'IPv6 unusable: no address of prefix {p} gets out. Check the prefix is assigned and routed to this server (host panel), then "Re-read network".',
  'a.diagnose': 'Network diagnostics',
  instRunning: 'Installing', instFailed: 'Install failed', instUnknown: 'New server', instSince: 'Started {ago}',
  'step.checks': 'Server checks', 'step.config': 'Configuration (name, port)', 'step.docker': 'Installing Docker', 'step.build': 'Building the agent', 'step.starting': 'Starting and connecting',
  v6filteredHint: 'IPv6 blocked by the host: only the main address gets out, every other address of prefix {p} is filtered (anti-spoofing). Ask the host to route the prefix to this server or lift the IPv6 filtering; the agent retries by itself every 30 min.',
  v6noneHint: 'No IPv6 exit, even with the main address: check the server IPv6 connectivity with the host.',
  results: 'Latest commands', noLogs: 'No logs.', saved: 'Saved',
  wPending: 'Install pending', wNodes: '{on}/{all} nodes online', wIps: '{n} IPs',
};

const DICT: Record<'fr' | 'en', Dict> = { fr, en };
export type Params = Record<string, string | number | null | undefined>;

export function translate(lang: 'fr' | 'en', key: string, params: Params = {}): string {
  const tpl = DICT[lang][key] ?? DICT.fr[key] ?? key;
  return tpl.replace(/\{(\w+)\}/g, (_m, name: string) => (params[name] === undefined || params[name] === null ? '' : String(params[name])));
}

export function useT() {
  const { lang } = useAddon();
  return useCallback((key: string, params?: Params) => translate(lang, key, params), [lang]);
}
