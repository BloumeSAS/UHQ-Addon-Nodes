import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

/** Réglages : édités dans le panel (Paramètres → Extensions → Nodes), jamais dans la page de l'addon. */
export interface NodesSettings {
  /** Adresse publique du panel (https://panel.exemple.fr) : les nodes s'y connectent. Obligatoire pour installer une node. */
  publicUrl: string;
  /** URL publique de l'addon si déployé SÉPARÉMENT (sinon `publicUrl` + /addon-proxy/nodes). */
  addonUrl: string;
  /** Détectées automatiquement depuis le navigateur d'un administrateur (prioritaires seulement si les champs ci-dessus sont vides). */
  autoPublicUrl: string;
  autoAddonUrl: string;
  /** Port du proxy sur les nouvelles nodes. */
  defaultPort: number;
  /** Nombre d'adresses IPv6 listées (une ligne par adresse dans le pool) pour les nouvelles nodes. */
  ipv6Count: number;
  /** Lignes « rotatives » (une IP différente à chaque connexion) en plus des lignes par IP. */
  rotationLines: boolean;
  /** Le proxy d'une node n'accepte que les connexions venant du panel (IP détectées automatiquement + liste ci-dessous). */
  restrictToPanel: boolean;
  extraAllowedIps: string;
  /** Une node à jour est mise à jour automatiquement dès qu'une nouvelle version de l'agent est disponible. */
  autoUpdate: boolean;
  /** Catégorie COMMUNE à plusieurs nodes (nom) : créée dans le panel au premier usage. Vide = chaque node a sa catégorie. */
  sharedCategory: string;
  /** Sans nouvelles de la node depuis N s : hors ligne (ses IP ne sont plus utilisées). */
  offlineAfterSec: number;
  /** Une IPv6 qui vise un site sans IPv6 sort par l'IPv4 de la node (sinon la connexion échoue). */
  v6FallbackV4: boolean;
  /** Réglages avancés appliqués à chaque NOUVELLE node (modifiables ensuite node par node). */
  defaults?: NodeAdvanced;
}

/** Réglages avancés d'une node (poussés à l'agent). 0 = illimité / automatique. */
export interface NodeAdvanced {
  /** Méthode IPv6 imposée : auto = routé → ndppd → adresses posées. */
  v6Mode: 'auto' | 'routed' | 'ndppd' | 'assigned';
  /** Taille du préfixe essayé (0 = automatique : /64 d'abord). */
  prefixLen: 0 | 48 | 56 | 64;
  /** Mode « adresses posées » + rotation : les adresses utilisées sont remplacées par des neuves. */
  refresh: boolean;
  /** Délai avant d'utiliser une adresse neuve (s). */
  warmupSec: number;
  /** Adresses remplacées au maximum par passage (toutes les 3 s). */
  refreshBatch: number;
  /** Connexions simultanées max sur la node (0 = illimité). */
  maxConns: number;
  /** Débit max de la node en Mbit/s, montant + descendant chacun (0 = illimité). */
  maxMbps: number;
  /** Sites interdits (domaine et ses sous-domaines, ou IP). */
  blockedHosts: string[];
  /** Ports de destination interdits (en plus du SMTP, toujours bloqué). */
  blockedPorts: number[];
}

export const DEFAULT_ADVANCED: NodeAdvanced = {
  v6Mode: 'auto',
  prefixLen: 0,
  refresh: true,
  warmupSec: 8,
  refreshBatch: 2000,
  maxConns: 0,
  maxMbps: 0,
  blockedHosts: [],
  blockedPorts: [],
};

export const DEFAULT_SETTINGS: NodesSettings = {
  publicUrl: '',
  addonUrl: '',
  autoPublicUrl: '',
  autoAddonUrl: '',
  defaultPort: 28900,
  ipv6Count: 256,
  rotationLines: true,
  restrictToPanel: true,
  extraAllowedIps: '',
  autoUpdate: false,
  offlineAfterSec: 30,
  v6FallbackV4: true,
  sharedCategory: '',
};

export interface NodeStats {
  cpu: number | null;
  cpus: number;
  load: number[];
  mem: { total: number; used: number } | null;
  disk: { total: number; used: number } | null;
  uptime: number;
  conns: number;
  total: number;
  rx: number;
  tx: number;
  refused: number;
  errors: number;
  smtp?: number;
  proxy: boolean;
}

export interface NodeNet {
  ipv4: string[];
  publicIpv4: string | null;
  publicIpv6: string | null;
  v6prefix: string | null;
  v6mode: 'routed' | 'ndp' | 'failed' | 'none';
  v6listed: number;
  iface: string | null;
}

/** Capacités détectées par l'agent (envoyées à l'inscription et à chaque battement). */
export interface NodeCaps {
  node_type: 'dual-stack' | 'ipv4-only' | 'ipv6-only' | 'none';
  ipv4_addresses: string[];
  ipv6_prefix: string | null;
  ipv6_mode: 'routed' | 'ndp' | 'failed' | 'none';
  ipv6_gateway: string | null;
  ipv6_repaired: boolean;
  /** Raison d'un échec IPv6 : filtered = seule l'adresse principale sort (filtrage de l'hébergeur), no_ipv6 = aucune sortie. */
  ipv6_reason?: 'filtered' | 'no_ipv6' | '';
  smtp_blocked: boolean;
  smtp_firewall: boolean;
}

export interface NodeRec {
  id: string;
  name: string;
  createdAt: string;
  enrolled: boolean;
  /** Empreinte SHA-256 du secret de la node (jamais le secret lui-même). */
  secretHash: string | null;
  /** Jeton d'installation à usage unique (empreinte) et son expiration. */
  install: { hash: string; expiresAt: number } | null;
  // ── Configuration (poussée à l'agent) ──
  host: string;
  port: number;
  user: string;
  pass: string;
  enabled: boolean;
  ipv4Extra: string[];
  ipv6Enabled: boolean;
  ipv6Prefix: string;
  ipv6Count: number;
  ipv6List: string[];
  ipv6ListPrefix: string | null;
  rotationLines: boolean;
  /** Lignes IPv4 dans le pool (désactivé : seules les IPv6 servent de sortie). */
  ipv4Lines?: boolean;
  adv?: NodeAdvanced;
  configVersion: number;
  // ── Catégorie du panel ──
  category: string | null;
  color: string;
  // ── État remonté par l'agent ──
  lastSeen: number | null;
  version: string | null;
  stats: NodeStats | null;
  net: NodeNet | null;
  hostInfo: { hostname?: string; os?: string | null; kernel?: string; arch?: string } | null;
  country: string | null;
  caps?: NodeCaps | null;
  history: { t: number; cpu: number | null; mem: number | null; conns: number; total?: number; rx: number; tx: number }[];
  logs: { at: number; level: string; msg: string }[];
  commands: { id: string; action: string; at: number }[];
  results: { id: string; action: string; ok: boolean; message: string; at: number }[];
  sync: { at: number; ok: boolean; total: number; message: string; sig: string } | null;
  lastUpdateAt: number | null;
  /** Démarrage de l'agent et préparation du réseau en cours (badge « mise à jour / configuration »). */
  agentStartedAt?: number | null;
  settling?: boolean;
  appliedVersion?: number;
}

interface StoreData {
  settings: NodesSettings;
  nodes: Record<string, NodeRec>;
  /** Commande d'installation « générique » de la page Nodes (usage unique, 2 h) : la node est créée à son inscription. */
  join?: { token: string; expiresAt: number } | null;
  /** Installations en cours (clé = empreinte du jeton) : affichées sur la page Nodes jusqu'à l'inscription, l'annulation ou l'échec. */
  installs?: Record<string, InstallProgress>;
}

export interface InstallProgress {
  hostname: string;
  name: string;
  step: string;
  status: 'running' | 'failed';
  message: string;
  startedAt: number;
  updatedAt: number;
}

/** Persistance JSON atomique (fichier 0600), mise de côté d'un fichier illisible — même mécanique que les autres addons. */
@Injectable()
export class StoreService implements OnModuleInit {
  private readonly logger = new Logger(StoreService.name);
  private readonly dbPath: string;
  data: StoreData = { settings: { ...DEFAULT_SETTINGS }, nodes: {} };
  private readOnly = false;
  private timer: NodeJS.Timeout | null = null;

  constructor() {
    const defaultDb = path.resolve(__dirname, '..', '..', '..', 'nodes-data.json');
    this.dbPath = path.resolve(process.env.DB_PATH ?? defaultDb);
  }

  onModuleInit() {
    try {
      if (fs.existsSync(this.dbPath)) {
        const p = JSON.parse(fs.readFileSync(this.dbPath, 'utf8'));
        this.data = { settings: { ...DEFAULT_SETTINGS, ...(p?.settings ?? {}) }, nodes: p?.nodes && typeof p.nodes === 'object' ? p.nodes : {}, join: p?.join ?? null, installs: {} };
        this.logger.log(`Données chargées depuis ${this.dbPath}`);
      } else {
        this.persistNow();
      }
    } catch {
      const aside = `${this.dbPath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.dbPath, aside);
        this.logger.error(`${this.dbPath} illisible — conservé sous ${aside} ; démarrage avec des données vides.`);
      } catch {
        this.logger.error(`${this.dbPath} illisible et impossible à mettre de côté — écritures désactivées pour ne rien écraser.`);
        this.readOnly = true;
      }
    }
  }

  restore(d: Partial<StoreData>): void {
    this.data = { settings: { ...DEFAULT_SETTINGS, ...(d.settings ?? {}) }, nodes: d.nodes && typeof d.nodes === 'object' ? d.nodes : {} };
    this.persistNow();
  }

  persist(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.persistNow();
    }, 4000); // regroupe les écritures : chaque heartbeat (5 s × N nodes) réécrivait tout le fichier, listes IPv6 comprises, de façon synchrone
  }

  persistNow(): void {
    if (this.readOnly) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const tmp = this.dbPath + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.dbPath);
    } catch (err) {
      this.logger.error('Erreur de persistance :', err);
    }
  }
}
