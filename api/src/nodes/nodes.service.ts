import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { PanelService, SyncLine } from './panel.service';
import { DEFAULT_ADVANCED, DEFAULT_SETTINGS, NodeAdvanced, NodeCaps, NodeNet, NodeRec, NodesSettings, NodeStats, StoreService } from './store.service';
import { own, safeKey } from '../common/own';

export const AGENT_FILES = ['agent.js', 'Dockerfile', 'update.sh', 'uninstall.sh'] as const;
const INSTALL_TTL_MS = 2 * 3600_000;
/** Adresses IPv6 listées par node (une ligne du pool chacune). */
const MAX_V6 = 50_000;

/** Retire les points en début et en fin de chaîne (sans expression régulière : saisie utilisateur). */
function trimDots(v: string): string {
  let a = 0;
  let b = v.length;
  while (a < b && v[a] === '.') a++;
  while (b > a && v[b - 1] === '.') b--;
  return v.slice(a, b);
}

/** Nettoie des réglages avancés reçus (valeurs bornées, listes filtrées). */
export function cleanAdvanced(input: any, base: NodeAdvanced = DEFAULT_ADVANCED): NodeAdvanced {
  const o: NodeAdvanced = { ...DEFAULT_ADVANCED, ...base, blockedHosts: [...(base.blockedHosts ?? [])], blockedPorts: [...(base.blockedPorts ?? [])] };
  if (!input || typeof input !== 'object') return o;
  const int = (v: unknown, min: number, max: number, d: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  if (['auto', 'routed', 'ndppd', 'assigned'].includes(input.v6Mode)) o.v6Mode = input.v6Mode;
  if (input.prefixLen !== undefined) o.prefixLen = ([0, 48, 56, 64].includes(Number(input.prefixLen)) ? Number(input.prefixLen) : 0) as NodeAdvanced['prefixLen'];
  if (input.refresh !== undefined) o.refresh = !!input.refresh;
  if (input.warmupSec !== undefined) o.warmupSec = int(input.warmupSec, 0, 120, 8);
  if (input.refreshBatch !== undefined) o.refreshBatch = int(input.refreshBatch, 1, 10000, 2000);
  if (input.maxConns !== undefined) o.maxConns = int(input.maxConns, 0, 1_000_000, 0);
  if (input.maxMbps !== undefined) o.maxMbps = int(input.maxMbps, 0, 100_000, 0);
  if (input.blockedHosts !== undefined) {
    const list = (Array.isArray(input.blockedHosts) ? input.blockedHosts : String(input.blockedHosts).split(/[\s,;]+/))
      .map((x: unknown) => trimDots(String(x).trim().toLowerCase().replace(/^\*\./, '')))
      .filter(Boolean);
    const bad = list.find((h: string) => !net.isIP(h) && !/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)*[a-z0-9-]{1,63}$/.test(h));
    if (bad) throw new BadRequestException(`Site invalide : ${bad}`);
    o.blockedHosts = [...new Set<string>(list)].slice(0, 2000);
  }
  if (input.blockedPorts !== undefined) {
    const list = (Array.isArray(input.blockedPorts) ? input.blockedPorts : String(input.blockedPorts).split(/[\s,;]+/)).filter((x: unknown) => String(x).trim() !== '');
    const bad = list.find((x: unknown) => !/^\d+$/.test(String(x)) || Number(x) < 1 || Number(x) > 65535);
    if (bad !== undefined) throw new BadRequestException(`Port invalide : ${bad}`);
    o.blockedPorts = [...new Set<number>(list.map(Number))].slice(0, 500);
  }
  return o;
}
const HISTORY_MAX = 1440; // 24 h à 1 point par minute
const ACTIONS = ['restart', 'update', 'resync', 'uninstall', 'diagnose'] as const;
export type NodeAction = (typeof ACTIONS)[number];

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const token = (n = 32) => randomBytes(n).toString('base64url');
const eq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Dossier des fichiers de l'agent (copiés dans dist/agent/files par nest-cli). */
function agentDir(): string {
  const a = path.join(__dirname, '..', 'agent', 'files');
  return fs.existsSync(a) ? a : path.join(process.cwd(), 'src', 'agent', 'files');
}

function v6groups(addr: string): number[] | null {
  const a = addr.split('%')[0];
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = a.includes('::') ? 8 - h.length - t.length : 0;
  const g = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((x) => parseInt(x || '0', 16));
  return g.length === 8 && g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : null;
}

const toBig = (g: number[]) => g.reduce((acc, x) => (acc << 16n) | BigInt(x), 0n);
const fromBig = (b: bigint) => {
  const g: string[] = [];
  for (let i = 7; i >= 0; i--) g.push(Number((b >> BigInt(i * 16)) & 0xffffn).toString(16));
  return g.join(':');
};
const compress = (addr: string) => addr.replace(/(^|:)0(:0)+(:|$)/, '::').replace(/:{3,}/, '::');

/**
 * Préfixe IPv6 normalisé « 2a01:4f8:1:2::/64 » (longueur /48 à /64 ; /64 si absente) d'une saisie, d'une adresse ou de
 * l'ancien format « 2a01:4f8:1:2 » (4 groupes = /64).
 */
export function normalizePrefix(input: string): string | null {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const [addrPart, lenPart] = raw.split('/');
  let addr = addrPart;
  if (!addr.includes('::') && addr.split(':').length === 4) addr += '::';
  const g = v6groups(addr.endsWith('::') ? addr + '1' : addr);
  const len = lenPart ? Number(lenPart) : 64;
  if (!g || !Number.isInteger(len) || len < 48 || len > 64) return null;
  if ((g[0] & 0xe000) !== 0x2000) return null; // IPv6 publique (2000::/3) uniquement
  const host = 128n - BigInt(len);
  return `${compress(fromBig((toBig(g) >> host) << host))}/${len}`;
}

function randomInPrefix(prefix: string): string {
  const [addr, l] = prefix.split('/');
  const host = 128n - BigInt(Number(l) || 64);
  const base = (toBig(v6groups(addr.endsWith('::') ? addr + '1' : addr)!) >> host) << host;
  let r = BigInt('0x' + randomBytes(16).toString('hex')) & ((1n << host) - 1n);
  if (r < 2n) r += 2n;
  return fromBig(base | r);
}

const isPublic4 = (ip: string) => {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return !(a === 10 || a === 127 || a === 0 || a >= 224 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254));
};

@Injectable()
export class NodesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NodesService.name);
  private timer: NodeJS.Timeout | null = null;
  private panelIps: string[] = [];
  private panelIpsAt = 0;
  private poolsCheckAt = 0;
  private readonly syncing = new Set<string>();
  private readonly sigMemo = new Map<string, { cheap: string; list: string[]; sig: string }>();
  readonly agentVersion: string;

  constructor(private readonly store: StoreService, private readonly panel: PanelService) {
    const src = fs.readFileSync(path.join(agentDir(), 'agent.js'), 'utf8');
    this.agentVersion = /AGENT_VERSION = '([^']+)'/.exec(src)?.[1] ?? '0.0.0';
  }

  onModuleInit() {
    this.timer = setInterval(() => void this.tick().catch((e) => this.logger.warn(`Supervision : ${e.message}`)), 10_000);
    this.timer.unref();
    void this.refreshPanelIps();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.store.persistNow();
  }

  get settings(): NodesSettings {
    return this.store.data.settings;
  }

  /** Adresse que les nodes appellent (script d'installation, battements). */
  agentBase(): string | null {
    const s = this.settings;
    const addon = (s.addonUrl || s.autoAddonUrl || '').trim().replace(/\/+$/, '');
    if (addon) return addon;
    const pub = (s.publicUrl || s.autoPublicUrl || '').trim().replace(/\/+$/, '');
    return pub ? `${pub}/addon-proxy/nodes` : null;
  }

  /** Addon embarqué dans le panel (relayé par /addon-proxy/nodes) : le panel le lance avec PANEL_URL sur l'adresse locale. */
  get bundled(): boolean {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?/i.test(process.env.PANEL_URL ?? 'http://localhost:8000');
  }

  /**
   * Détection automatique des URL publiques, depuis la requête d'un ADMINISTRATEUR authentifié (jamais d'un appel anonyme) :
   * l'origine (Origin / Referer) de son navigateur est l'adresse publique du panel (embarqué) ou de l'addon (déploiement séparé).
   */
  observeOrigin(req: { headers: Record<string, unknown> }) {
    let origin = '';
    let path = '';
    try {
      const raw = String(req.headers['origin'] || req.headers['referer'] || '');
      const u = new URL(raw);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return;
      origin = `${u.protocol}//${u.host}`;
      path = u.pathname;
    } catch {
      return;
    }
    const s = this.settings;
    const key = this.bundled || path.startsWith('/addon-proxy/') ? 'autoPublicUrl' : 'autoAddonUrl';
    if (s[key] !== origin) {
      s[key] = origin;
      for (const n of Object.values(this.store.data.nodes)) n.configVersion += 1;
      this.store.persist();
      this.logger.log(`URL détectée automatiquement (${key === 'autoPublicUrl' ? 'panel' : 'addon'}) : ${origin}`);
    }
  }

  // ───────────────────────────── réglages ─────────────────────────────

  updateSettings(input: Partial<NodesSettings>): NodesSettings {
    const s = { ...this.settings };
    const url = (v: unknown) => {
      let t = String(v ?? '').trim();
      while (t.endsWith('/')) t = t.slice(0, -1); // sans expression régulière (pas de retour arrière coûteux)
      if (!t) return '';
      let u: URL;
      try {
        u = new URL(t);
      } catch {
        throw new BadRequestException(`URL invalide : ${t}`);
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new BadRequestException('URL http(s) attendue');
      return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/+$/, '');
    };
    if (input.publicUrl !== undefined) s.publicUrl = url(input.publicUrl);
    if (input.addonUrl !== undefined) s.addonUrl = url(input.addonUrl);
    if (input.defaultPort !== undefined) s.defaultPort = this.port(input.defaultPort);
    if (input.ipv6Count !== undefined) s.ipv6Count = Math.min(MAX_V6, Math.max(0, Math.round(Number(input.ipv6Count) || 0)));
    if (input.offlineAfterSec !== undefined) s.offlineAfterSec = Math.min(600, Math.max(15, Math.round(Number(input.offlineAfterSec) || 30)));
    for (const k of ['rotationLines', 'restrictToPanel', 'autoUpdate', 'v6FallbackV4'] as const) if (input[k] !== undefined) s[k] = !!input[k];
    if (input.defaults !== undefined) s.defaults = cleanAdvanced(input.defaults, s.defaults ?? DEFAULT_ADVANCED);
    if (input.sharedCategory !== undefined) s.sharedCategory = String(input.sharedCategory ?? '').replace(/[^\p{L}\p{N} ._()\-#]/gu, '').trim().slice(0, 60);
    if (input.extraAllowedIps !== undefined) {
      const ips = String(input.extraAllowedIps).split(/[\s,;]+/).filter(Boolean);
      const bad = ips.find((ip) => !net.isIP(ip));
      if (bad) throw new BadRequestException(`IP invalide : ${bad}`);
      s.extraAllowedIps = ips.join('\n');
    }
    this.store.data.settings = s;
    // Toute la configuration poussée aux nodes peut dépendre des réglages (IP autorisées, repli IPv4…).
    for (const n of Object.values(this.store.data.nodes)) n.configVersion += 1;
    this.store.persist();
    return s;
  }

  private port(v: unknown): number {
    const p = Math.round(Number(v));
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new BadRequestException('Port entre 1024 et 65535');
    return p;
  }

  // ───────────────────────────── nodes ─────────────────────────────

  get(id: string): NodeRec {
    // Clé PROPRE seulement : un identifiant « __proto__ » / « constructor » ne doit jamais renvoyer un objet du prototype.
    const n = Object.prototype.hasOwnProperty.call(this.store.data.nodes, id) ? own(this.store.data.nodes, id) : undefined;
    if (!n) throw new NotFoundException('Node introuvable');
    return n;
  }

  status(n: NodeRec): 'pending' | 'online' | 'offline' {
    if (!n.enrolled) return 'pending';
    // Seuil minimal de 60 s (un battement toutes les 5 s : 12 battements manqués), 5 min pendant une préparation réseau ou une mise à jour.
    const busy = !!n.settling || (!!n.lastUpdateAt && Date.now() - n.lastUpdateAt < 10 * 60_000);
    const limit = Math.max(this.settings.offlineAfterSec, 60) * 1000 * (busy ? 5 : 1);
    return n.lastSeen && Date.now() - n.lastSeen < limit ? 'online' : 'offline';
  }

  /** Vue publique (admin) d'une node : jamais le secret ni l'empreinte du jeton. */
  /** Mise à jour lancée et pas encore terminée (nouvel agent démarré ET réseau prêt), 15 min au plus. */
  updating(n: NodeRec): boolean {
    if (!n.lastUpdateAt || Date.now() - n.lastUpdateAt > 15 * 60_000) return false;
    if (n.commands.some((c) => c.action === 'update')) return true;
    return !n.agentStartedAt || n.agentStartedAt < n.lastUpdateAt || !!n.settling || this.status(n) !== 'online';
  }

  view(n: NodeRec, detail = false) {
    const lines = detail ? this.lines(n) : [];
    const counts = detail
      ? { v4: lines.filter((l) => net.isIPv4(l.egress) && !l.rotate).length, v6: lines.filter((l) => net.isIPv6(l.egress) && !l.rotate).length }
      : this.lineCounts(n);
    return {
      id: n.id,
      name: n.name,
      createdAt: n.createdAt,
      status: this.status(n),
      enrolled: n.enrolled,
      installPending: !!n.install && n.install.expiresAt > Date.now(),
      installExpiresAt: n.install?.expiresAt ?? null,
      host: n.host,
      effectiveHost: n.host || n.net?.publicIpv4 || null,
      port: n.port,
      user: n.user,
      pass: n.pass,
      enabled: n.enabled,
      ipv4Extra: n.ipv4Extra,
      ipv6Enabled: n.ipv6Enabled,
      ipv6Prefix: n.ipv6Prefix,
      ipv6Count: n.ipv6Count,
      rotationLines: n.rotationLines,
      category: n.category,
      color: n.color,
      lastSeen: n.lastSeen,
      version: n.version,
      latestVersion: this.agentVersion,
      updateAvailable: !!n.version && n.version !== this.agentVersion,
      stats: n.stats,
      net: n.net,
      hostInfo: n.hostInfo,
      country: n.country,
      caps: n.caps ?? null,
      ipCount: counts,
      ipv4Lines: n.ipv4Lines !== false,
      adv: n.adv ?? DEFAULT_ADVANCED,
      updating: this.updating(n),
      configuring: this.status(n) === 'online' && (!!n.settling || (n.appliedVersion !== undefined && n.appliedVersion !== n.configVersion)),
      sharedName: this.settings.sharedCategory || null,
      sync: n.sync ? { at: n.sync.at, ok: n.sync.ok, total: n.sync.total, message: n.sync.message } : null,
      results: n.results.slice(-10),
      pendingCommands: n.commands.map((c) => c.action),
      ...(detail
        ? {
            history: n.history,
            logs: n.logs.slice(-200),
            lines: lines.slice(0, 5000).map((l) => ({ egress: l.egress, username: l.username, rotate: !!l.rotate })),
          }
        : {}),
    };
  }

  list() {
    return Object.values(this.store.data.nodes)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((n) => this.view(n));
  }

  private newInstall(n: NodeRec) {
    const t = token();
    n.install = { hash: sha(t), expiresAt: Date.now() + INSTALL_TTL_MS };
    return t;
  }

  installCommand(t: string) {
    const base = this.agentBase();
    if (!base) throw new BadRequestException("Adresse du panel inconnue : rechargez la page Nodes depuis le panel (détection automatique).");
    return `curl -fsSL "${base}/api/agent/install.sh?t=${t}" | sudo bash`;
  }

  /** Commande d'installation de la page Nodes : usage unique, 2 h, renouvelée dès qu'une node l'a utilisée ou qu'elle expire. */
  joinCommand(renew = false) {
    const j = this.store.data.join;
    if (renew || !j || j.expiresAt < Date.now() + 5 * 60_000) {
      this.store.data.join = { token: token(), expiresAt: Date.now() + INSTALL_TTL_MS };
      this.store.persist();
    }
    const cur = this.store.data.join!;
    return { command: this.installCommand(cur.token), expiresAt: cur.expiresAt };
  }

  private isJoinToken(t: string): boolean {
    const j = this.store.data.join;
    return !!j && !!t && j.expiresAt > Date.now() && eq(sha(j.token), sha(t));
  }

  /** Jeton d'installation valide (commande de la page ou réinstallation d'une node précise). */
  tokenValid(t: string): boolean {
    return this.isJoinToken(t) || !!this.byInstallToken(t);
  }

  create(input: { name?: string; host?: string; port?: number; ipv4Extra?: string; ipv6Prefix?: string; ipv6Count?: number; ipv6Enabled?: boolean; color?: string }) {
    const n = this.newNode(input);
    const t = this.newInstall(n);
    this.store.persist();
    return { node: this.view(n), command: this.installCommand(t), expiresAt: n.install!.expiresAt };
  }

  private newNode(input: { name?: string; host?: string; port?: number; ipv4Extra?: string; ipv6Prefix?: string; ipv6Count?: number; ipv6Enabled?: boolean; color?: string }): NodeRec {
    if (Object.keys(this.store.data.nodes).length >= 200) throw new BadRequestException('200 nodes au maximum.');
    const id = randomBytes(8).toString('hex');
    const s = this.settings;
    const n: NodeRec = {
      id,
      name: this.cleanName(input.name) || `Node ${Object.keys(this.store.data.nodes).length + 1}`,
      createdAt: new Date().toISOString(),
      enrolled: false,
      secretHash: null,
      install: null,
      host: '',
      port: s.defaultPort,
      user: `n${randomBytes(4).toString('hex')}`,
      pass: token(18),
      enabled: true,
      ipv4Extra: [],
      ipv6Enabled: true,
      ipv6Prefix: '',
      ipv6Count: s.ipv6Count,
      ipv6List: [],
      ipv6ListPrefix: null,
      rotationLines: s.rotationLines,
      adv: cleanAdvanced(null, s.defaults ?? DEFAULT_ADVANCED),
      configVersion: 1,
      category: null,
      color: /^#[0-9a-f]{6}$/i.test(String(input.color ?? '')) ? String(input.color) : '#0ea5e9',
      lastSeen: null,
      version: null,
      stats: null,
      net: null,
      hostInfo: null,
      country: null,
      history: [],
      logs: [],
      commands: [],
      results: [],
      sync: null,
      lastUpdateAt: null,
    };
    this.applyEdit(n, input);
    this.store.data.nodes[safeKey(id)] = n;
    return n;
  }

  /** Nouvelle commande d'installation (première installation, ou réinstallation : l'ancien secret cesse alors de fonctionner). */
  reinstall(id: string) {
    const n = this.get(id);
    const t = this.newInstall(n);
    this.store.persist();
    return { command: this.installCommand(t), expiresAt: n.install!.expiresAt };
  }

  private cleanName(v: unknown) {
    return String(v ?? '').replace(/[^\p{L}\p{N} ._()\-#]/gu, '').trim().slice(0, 50);
  }

  private applyEdit(n: NodeRec, input: any) {
    if (input.name !== undefined) n.name = this.cleanName(input.name) || n.name;
    if (input.host !== undefined) {
      const h = String(input.host ?? '').trim().toLowerCase();
      if (h && !net.isIP(h) && !/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/.test(h)) throw new BadRequestException('Hôte invalide (IP ou nom de domaine)');
      n.host = h;
    }
    if (input.port !== undefined) n.port = this.port(input.port);
    if (input.ipv4Extra !== undefined) {
      const ips = (Array.isArray(input.ipv4Extra) ? input.ipv4Extra : String(input.ipv4Extra).split(/[\s,;]+/)).map((x: string) => String(x).trim()).filter(Boolean);
      const bad = ips.find((ip: string) => !isPublic4(ip));
      if (bad) throw new BadRequestException(`IPv4 publique invalide : ${bad}`);
      n.ipv4Extra = [...new Set<string>(ips)].slice(0, 1024);
    }
    if (input.ipv6Prefix !== undefined) {
      const raw = String(input.ipv6Prefix ?? '').trim();
      if (raw && !normalizePrefix(raw)) throw new BadRequestException('Préfixe IPv6 invalide (ex. 2a01:4f8:1:2::/64, de /48 à /64)');
      n.ipv6Prefix = raw ? normalizePrefix(raw)! : '';
    }
    if (input.ipv6Count !== undefined) n.ipv6Count = Math.min(MAX_V6, Math.max(0, Math.round(Number(input.ipv6Count) || 0)));
    if (input.ipv6Enabled !== undefined) n.ipv6Enabled = !!input.ipv6Enabled;
    if (input.rotationLines !== undefined) n.rotationLines = !!input.rotationLines;
    if (input.ipv4Lines !== undefined) n.ipv4Lines = !!input.ipv4Lines;
    if (input.adv !== undefined) n.adv = cleanAdvanced(input.adv, n.adv ?? DEFAULT_ADVANCED);
    if (input.enabled !== undefined) n.enabled = !!input.enabled;
    if (input.color !== undefined && /^#[0-9a-f]{6}$/i.test(String(input.color))) n.color = String(input.color);
    this.ensureV6List(n);
  }

  update(id: string, input: any) {
    const n = this.get(id);
    this.applyEdit(n, input);
    n.configVersion += 1;
    this.store.persist();
    void this.syncNode(n);
    return this.view(n);
  }

  /** Liste d'adresses IPv6 (une ligne du pool par adresse) : regénérée si le préfixe ou le nombre change. */
  private ensureV6List(n: NodeRec, force = false) {
    const prefix = normalizePrefix(n.ipv6Prefix) ?? n.net?.v6prefix ?? null;
    if (!prefix || !n.ipv6Enabled) {
      if (n.ipv6List.length) {
        n.ipv6List = [];
        n.ipv6ListPrefix = null;
        n.configVersion += 1;
      }
      return;
    }
    if (!force && n.ipv6ListPrefix === prefix && n.ipv6List.length === n.ipv6Count) return;
    const keep = force || n.ipv6ListPrefix !== prefix ? [] : n.ipv6List.slice(0, n.ipv6Count);
    const set = new Set(keep);
    while (set.size < n.ipv6Count) set.add(randomInPrefix(prefix));
    n.ipv6List = [...set];
    n.ipv6ListPrefix = prefix;
    n.configVersion += 1;
  }

  action(id: string, action: string) {
    const n = this.get(id);
    if (action === 'regenerate-ipv6') {
      this.ensureV6List(n, true);
      this.store.persist();
      void this.syncNode(n);
      return { queued: false, message: `${n.ipv6List.length} adresses IPv6 régénérées` };
    }
    if (action === 'rotate-credentials') {
      n.pass = token(18);
      n.configVersion += 1;
      this.store.persist();
      void this.syncNode(n);
      return { queued: false, message: 'Nouveau mot de passe du proxy appliqué' };
    }
    if (action === 'start' || action === 'stop') {
      n.enabled = action === 'start';
      n.configVersion += 1;
      this.store.persist();
      void this.syncNode(n);
      return { queued: false, message: n.enabled ? 'Proxy démarré' : 'Proxy arrêté' };
    }
    if (!(ACTIONS as readonly string[]).includes(action)) throw new BadRequestException('Action inconnue');
    if (!n.enrolled) throw new BadRequestException("La node n'est pas encore installée.");
    if (n.commands.some((c) => c.action === action)) return { queued: true, message: 'Déjà en attente' };
    n.commands.push({ id: randomBytes(6).toString('hex'), action, at: Date.now() });
    if (action === 'update') n.lastUpdateAt = Date.now();
    this.store.persist();
    return { queued: true, message: this.status(n) === 'online' ? 'Envoyée à la node' : 'Sera envoyée dès que la node sera en ligne' };
  }

  async remove(id: string, opts: { uninstall: boolean; deleteCategory: boolean }) {
    const n = this.get(id);
    if (opts.uninstall && n.enrolled && this.status(n) === 'online') {
      // La node reçoit l'ordre de désinstallation à son prochain battement ; la fiche est retirée ensuite.
      n.commands.push({ id: randomBytes(6).toString('hex'), action: 'uninstall', at: Date.now() });
      (n as any).removeAfterUninstall = { deleteCategory: opts.deleteCategory };
      this.store.persist();
      return { pending: true };
    }
    await this.finalizeRemoval(n, opts.deleteCategory);
    return { pending: false };
  }

  private async finalizeRemoval(n: NodeRec, deleteCategory: boolean) {
    try {
      await this.panel.remove(n.id, n.category, deleteCategory);
    } catch (e: any) {
      this.logger.warn(`Retrait des IP de la node ${n.name} dans le panel : ${e.message}`);
    }
    delete this.store.data.nodes[safeKey(n.id)];
    this.store.persist();
  }

  /** Rattache la node à la catégorie COMMUNE (créée dans le panel si besoin) : plusieurs nodes / pays dans une seule catégorie. */
  async useSharedCategory(id: string) {
    const n = this.get(id);
    const name = this.settings.sharedCategory;
    if (!name) throw new BadRequestException('Aucune catégorie commune : renseignez son nom dans Paramètres → Extensions → Nodes.');
    n.category = await this.panel.sharedCategory(name);
    n.sync = null;
    this.store.persist();
    await this.syncNode(n, true);
    return this.view(n);
  }

  async createCategory(id: string) {
    const n = this.get(id);
    if (n.category) {
      const pools = await this.panel.pools().catch(() => null);
      if (!pools || pools.includes(n.category)) throw new BadRequestException(`Catégorie déjà créée : ${n.category}`);
    }
    n.category = await this.panel.createCategory(n.id, n.name, n.color);
    n.sync = null;
    this.store.persist();
    await this.syncNode(n);
    return this.view(n);
  }

  // ───────────────────────────── lignes du pool ─────────────────────────────

  /** Lignes de la node pour le pool du panel : une par IPv4, une par IPv6 listée, + lignes rotatives. */
  lines(n: NodeRec): (SyncLine & { username: string; rotate?: boolean })[] {
    const host = n.host || n.net?.publicIpv4 || n.net?.publicIpv6;
    if (!host || !n.net) return [];
    const hostUrl = net.isIPv6(host) ? `[${host}]` : host;
    const make = (username: string, egress: string, rotate = false) => ({
      url: `http://${encodeURIComponent(username)}:${encodeURIComponent(n.pass)}@${hostUrl}:${n.port}`,
      host,
      port: n.port,
      egress,
      country: n.country,
      username,
      rotate,
    });
    const out: (SyncLine & { username: string; rotate?: boolean })[] = [];
    // Node IPv6 seule : aucune ligne IPv4 (l'adresse de l'interface n'est pas une sortie publique).
    const v4 = n.caps?.node_type === 'ipv6-only' || n.ipv4Lines === false ? [] : [...new Set([...(n.net.ipv4 ?? []), ...n.ipv4Extra])];
    for (const ip of v4) out.push(make(`${n.user}-ip-${ip}`, isPublic4(ip) ? ip : n.net.publicIpv4 || ip));
    const v6ok = n.ipv6Enabled && (n.net.v6mode === 'routed' || n.net.v6mode === 'ndp');
    if (v6ok) for (const ip of n.ipv6List) out.push(make(`${n.user}-ip-${ip.replace(/:/g, '_')}`, ip));
    // Plus de lignes « rotatives » séparées : avec la rotation, CHAQUE ligne change déjà d'IP à chaque connexion (elles faisaient doublon).
    return out;
  }

  /** Nombre de lignes sans les construire (liste des nodes rafraîchie toutes les 5 s, jusqu'à 50 000 IP par node). */
  private lineCounts(n: NodeRec) {
    if (!(n.host || n.net?.publicIpv4 || n.net?.publicIpv6) || !n.net) return { v4: 0, v6: 0 };
    const v4 = n.caps?.node_type === 'ipv6-only' || n.ipv4Lines === false ? 0 : new Set([...(n.net.ipv4 ?? []), ...n.ipv4Extra]).size;
    const v6ok = n.ipv6Enabled && (n.net.v6mode === 'routed' || n.net.v6mode === 'ndp');
    return { v4, v6: v6ok ? n.ipv6List.length : 0 };
  }

  /** Envoie au panel les lignes de la node (si elle a une catégorie). Une seule synchronisation à la fois par node. */
  async syncNode(n: NodeRec, force = false): Promise<void> {
    if (!n.category || this.syncing.has(n.id)) return;
    const online = this.status(n) === 'online' && n.enabled && !!n.stats?.proxy;
    // Passe rapide : la supervision appelle cette méthode toutes les 10 s ; reconstruire 50 000 lignes + un hash SHA-256 pour rien coûtait cher.
    // Si aucune entrée des lignes n'a changé (mêmes réglages, même tableau d'adresses), la signature précédente reste valable.
    const cheap = JSON.stringify([n.category, online, n.host, n.net?.publicIpv4, n.net?.publicIpv6, n.net?.ipv4, n.ipv4Extra, n.net?.v6mode, n.port, n.user, n.pass, n.ipv6Enabled, n.ipv4Lines, n.caps?.node_type, n.country, n.ipv6List.length]);
    const memo = this.sigMemo.get(n.id);
    if (!force && memo && memo.cheap === cheap && memo.list === n.ipv6List && n.sync?.ok && n.sync.sig === memo.sig) return;
    const lines = this.lines(n);
    const sig = createHash('sha256').update(JSON.stringify([n.category, online, lines.map((l) => l.url)])).digest('hex');
    this.sigMemo.set(n.id, { cheap, list: n.ipv6List, sig });
    if (!force && n.sync?.ok && n.sync.sig === sig) return;
    this.syncing.add(n.id);
    try {
      const r = await this.panel.sync(n.id, n.category, online, lines);
      if (r.poolMissing) {
        this.logger.warn(`Catégorie « ${n.category} » supprimée dans le panel : la node ${n.name} n'a plus de catégorie.`);
        n.category = null;
        n.sync = { at: Date.now(), ok: false, total: 0, message: 'Catégorie supprimée dans le panel', sig: '' };
      } else {
        n.sync = { at: Date.now(), ok: true, total: lines.length, message: online ? `${lines.length} IP actives` : `${lines.length} IP (node hors ligne)`, sig };
      }
    } catch (e: any) {
      n.sync = { at: Date.now(), ok: false, total: lines.length, message: String(e.message).slice(0, 200), sig: '' };
      this.logger.warn(`Synchronisation de ${n.name} : ${e.message}`);
    } finally {
      this.syncing.delete(n.id);
      this.store.persist();
    }
  }

  // ───────────────────────────── agent ─────────────────────────────

  /** Node du jeton d'installation (valide, non expiré, non utilisé), ou null. */
  byInstallToken(t: string): NodeRec | null {
    if (!t || t.length > 100) return null;
    const h = sha(t);
    for (const n of Object.values(this.store.data.nodes)) {
      if (n.install && n.install.expiresAt > Date.now() && eq(n.install.hash, h)) return n;
    }
    return null;
  }

  bySecret(secret: string): NodeRec | null {
    if (!secret || secret.length > 200) return null;
    const h = sha(secret);
    for (const n of Object.values(this.store.data.nodes)) if (n.secretHash && eq(n.secretHash, h)) return n;
    return null;
  }

  agentFile(name: string): Buffer {
    if (!(AGENT_FILES as readonly string[]).includes(name)) throw new NotFoundException();
    return fs.readFileSync(path.join(agentDir(), name));
  }

  /** Script d'installation : variables (adresse, jeton, port et nom par défaut) + corps commun `install.sh` (vérifications, questions, installation). */
  installScript(t: string): string {
    const base = this.agentBase()!;
    const n = this.byInstallToken(t);
    const q = (v: string) => `'${v.replace(/'/g, '')}'`;
    return [
      '#!/bin/bash',
      `# UHQ Panel OS — installation d'une node (jeton à usage unique, valable 2 h). Agent ${this.agentVersion}.`,
      `BASE=${q(base)}`,
      `TOKEN=${q(t)}`,
      `DEFAULT_PORT=${q(String(n?.port ?? this.settings.defaultPort))}`,
      `DEFAULT_NAME=${q(n ? n.name.replace(/[^\p{L}\p{N} ._()#-]/gu, '') : '')}`,
      `MODE=${q(n ? 'reinstall' : 'join')}`,
      fs.readFileSync(path.join(agentDir(), 'install.sh'), 'utf8').replace(/\r\n/g, '\n'),
    ].join('\n');
  }

  enroll(t: string, info: any): { nodeId: string; secret: string } | null {
    if (this.store.data.installs) delete this.store.data.installs[safeKey(sha(t))];
    let n = this.byInstallToken(t);
    if (!n && this.isJoinToken(t)) {
      // Commande de la page Nodes : la node est créée maintenant (nom et port choisis sur le serveur) ; une RÉINSTALLATION sur le même
      // serveur reprend la fiche existante (même catégorie, mêmes lignes du pool), son ancien secret cesse de fonctionner.
      const rep = String(info?.replaces ?? '');
      const prev = /^[a-f0-9]{16}$/.test(rep) && Object.prototype.hasOwnProperty.call(this.store.data.nodes, rep) ? own(this.store.data.nodes, rep) : undefined;
      n = prev ?? this.newNode({});
      this.store.data.join = null; // usage unique : une nouvelle commande sera générée pour la suivante
    }
    if (!n) return null;
    // Nom par défaut du script (= nom d'hôte) : on garde celui de la node reprise ; un nom saisi la renomme.
    const keepName = n.enrolled && String(info?.name ?? '') === String(info?.hostname ?? '');
    if (info?.name !== undefined && !keepName) n.name = this.cleanName(info.name) || n.name;
    // Mode imposé par le script d'installation (--ipv4-only / --ipv6-only).
    if (info?.mode === 'ipv4-only') n.ipv6Enabled = false;
    if (info?.mode === 'ipv6-only') n.ipv4Lines = false;
    if (info?.port !== undefined) {
      const p = Math.round(Number(info.port));
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) n.port = p;
    }
    const secret = token(32);
    n.secretHash = sha(secret);
    n.install = null; // usage unique
    n.enrolled = true;
    n.lastSeen = Date.now();
    n.version = String(info?.version ?? '').slice(0, 20) || null;
    n.hostInfo = { hostname: String(info?.hostname ?? '').slice(0, 100) };
    n.caps = this.parseCaps(info?.capabilities);
    n.configVersion += 1;
    n.commands = [];
    this.store.persist();
    this.logger.log(`Node « ${n.name} » inscrite (${n.hostInfo.hostname}).`);
    return { nodeId: n.id, secret };
  }

  /**
   * Progression d'une installation lancée sur un serveur (script) : « en cours » sur la page Nodes ; annulée (Ctrl+C, session fermée)
   * = retirée ; échouée = affichée 10 min avec la raison ; réussie = remplacée par la node à son inscription.
   */
  progress(t: string, body: any): boolean {
    if (!this.tokenValid(t)) return false;
    const key = sha(t);
    const installs = (this.store.data.installs ??= {});
    const status = String(body?.status ?? 'running');
    const clean = (v: unknown, n: number) => String(v ?? '').replace(/[\x00-\x1f<>]/g, '').slice(0, n);
    if (status === 'cancelled' || status === 'done') {
      delete installs[key];
    } else {
      const prev = installs[key];
      if (!prev && Object.keys(installs).length >= 50) return true;
      installs[key] = {
        hostname: clean(body?.hostname, 100) || prev?.hostname || '',
        name: clean(body?.name, 50) || prev?.name || '',
        step: ['checks', 'config', 'docker', 'build', 'starting'].includes(body?.step) ? body.step : prev?.step ?? 'checks',
        status: status === 'failed' ? 'failed' : 'running',
        message: clean(body?.message, 200),
        startedAt: prev?.startedAt ?? Date.now(),
        updatedAt: Date.now(),
      };
    }
    this.store.persist();
    return true;
  }

  installsView() {
    return Object.entries(this.store.data.installs ?? {})
      .map(([id, v]) => ({ id: id.slice(0, 12), ...v }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Configuration poussée à l'agent. */
  private agentConfig(n: NodeRec) {
    const s = this.settings;
    const allow = s.restrictToPanel ? [...new Set([...this.panelIps, ...s.extraAllowedIps.split(/\s+/).filter(Boolean)])] : [];
    return {
      version: n.configVersion,
      enabled: n.enabled,
      port: n.port,
      user: n.user,
      pass: n.pass,
      allowIps: allow,
      ipv4Extra: n.ipv4Extra,
      ipv6Enabled: n.ipv6Enabled,
      ipv6Prefix: n.ipv6Prefix,
      ipv6List: n.ipv6List,
      rotate: n.rotationLines,
      v6FallbackV4: s.v6FallbackV4 && n.ipv4Lines !== false && n.caps?.node_type !== 'ipv6-only',
      adv: n.adv ?? DEFAULT_ADVANCED,
    };
  }

  heartbeat(n: NodeRec, body: any) {
    const wasOnline = this.status(n) === 'online';
    n.lastSeen = Date.now();
    n.version = String(body?.version ?? '').slice(0, 20) || n.version;
    if (typeof body?.startedAt === 'number' && Number.isFinite(body.startedAt)) n.agentStartedAt = body.startedAt;
    n.settling = body?.settling === true;
    n.appliedVersion = Number(body?.configVersion ?? 0);
    const st = body?.stats ?? {};
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const stats: NodeStats = {
      cpu: typeof st.cpu === 'number' ? st.cpu : null,
      cpus: num(st.cpus),
      load: Array.isArray(st.load) ? st.load.slice(0, 3).map(num) : [],
      mem: st.mem && typeof st.mem === 'object' ? { total: num(st.mem.total), used: num(st.mem.used) } : null,
      disk: st.disk && typeof st.disk === 'object' ? { total: num(st.disk.total), used: num(st.disk.used) } : null,
      uptime: num(st.uptime),
      conns: num(st.conns),
      total: num(st.total),
      rx: num(st.rx),
      tx: num(st.tx),
      refused: num(st.refused),
      smtp: num(st.smtp),
      errors: num(st.errors),
      proxy: !!st.proxy,
    };
    n.stats = stats;
    const nt = body?.net ?? {};
    const prevPrefix = n.net?.v6prefix;
    const prevMode = n.net?.v6mode;
    const net4 = Array.isArray(nt.ipv4) ? nt.ipv4.filter((x: unknown) => net.isIPv4(String(x))).slice(0, 1024).map(String) : [];
    const v6mode = ['routed', 'ndp', 'failed', 'none'].includes(nt.v6mode) ? nt.v6mode : 'none';
    n.net = {
      ipv4: net4,
      publicIpv4: net.isIPv4(String(nt.publicIpv4 ?? '')) ? String(nt.publicIpv4) : null,
      publicIpv6: net.isIPv6(String(nt.publicIpv6 ?? '')) ? String(nt.publicIpv6) : null,
      v6prefix: normalizePrefix(String(nt.v6prefix ?? '')),
      v6mode: v6mode as NodeNet['v6mode'],
      v6listed: num(nt.v6listed),
      iface: nt.iface ? String(nt.iface).slice(0, 30) : null,
    };
    n.caps = this.parseCaps(body?.capabilities) ?? n.caps ?? null;
    const h = body?.host ?? {};
    n.hostInfo = { hostname: String(h.hostname ?? '').slice(0, 100), os: h.os ? String(h.os).slice(0, 100) : null, kernel: String(h.kernel ?? '').slice(0, 60), arch: String(h.arch ?? '').slice(0, 20) };
    if (prevPrefix !== n.net.v6prefix || prevMode !== n.net.v6mode) this.ensureV6List(n);
    if (!n.country && n.net.publicIpv4) void this.panel.country(n.net.publicIpv4).then((c) => c && ((n.country = c), this.store.persist()));

    // Historique : 1 point par minute.
    const last = n.history[n.history.length - 1];
    if (!last || Date.now() - last.t >= 60_000) {
      n.history.push({ t: Date.now(), cpu: stats.cpu, mem: stats.mem ? Math.round((stats.mem.used / Math.max(1, stats.mem.total)) * 1000) / 10 : null, conns: stats.conns, total: stats.total, rx: stats.rx, tx: stats.tx });
      if (n.history.length > HISTORY_MAX) n.history.splice(0, n.history.length - HISTORY_MAX);
    }
    for (const l of Array.isArray(body?.logs) ? body.logs.slice(-50) : []) {
      n.logs.push({ at: num(l?.at) || Date.now(), level: String(l?.level ?? 'info').slice(0, 10), msg: String(l?.msg ?? '').slice(0, 500) });
    }
    if (n.logs.length > 300) n.logs.splice(0, n.logs.length - 300);
    for (const r of Array.isArray(body?.results) ? body.results.slice(0, 20) : []) {
      // Résultat d'une commande envoyée : on complète son entrée (action connue côté addon).
      const prev = n.results.find((x) => x.id === String(r?.id ?? ''));
      const entry = prev ?? { id: String(r?.id ?? ''), action: '', ok: false, message: '', at: 0 };
      entry.ok = !!r?.ok;
      entry.message = String(r?.message ?? '').slice(0, 300);
      entry.at = Date.now();
      if (!prev) n.results.push(entry);
      if ((n as any).removeAfterUninstall && r?.ok && entry.action === 'uninstall') {
        const opts = (n as any).removeAfterUninstall;
        setTimeout(() => void this.finalizeRemoval(n, !!opts.deleteCategory), 2000);
      }
    }
    if (n.results.length > 30) n.results.splice(0, n.results.length - 30);

    // Mise à jour automatique (au plus une tentative toutes les 15 min).
    if (this.settings.autoUpdate && n.version && n.version !== this.agentVersion && !n.commands.some((c) => c.action === 'update') && (!n.lastUpdateAt || Date.now() - n.lastUpdateAt > 15 * 60_000)) {
      n.commands.push({ id: randomBytes(6).toString('hex'), action: 'update', at: Date.now() });
      n.lastUpdateAt = Date.now();
      this.logger.log(`Mise à jour automatique de la node ${n.name} (${n.version} → ${this.agentVersion}).`);
    }

    const commands = n.commands.splice(0).map((c) => ({ id: c.id, action: c.action }));
    for (const c of commands) n.results.push({ id: c.id, action: c.action, ok: true, message: 'envoyée', at: Date.now() });
    const agentVer = Number(body?.configVersion ?? 0);
    this.store.persist();
    if (!wasOnline) this.logger.log(`Node « ${n.name} » en ligne.`);
    void this.syncNode(n);
    return { config: agentVer !== n.configVersion ? this.agentConfig(n) : null, commands };
  }

  /** Capacités annoncées par l'agent (poignée de main + battements), assainies. */
  parseCaps(c: any): NodeCaps | null {
    if (!c || typeof c !== 'object') return null;
    const types = ['dual-stack', 'ipv4-only', 'ipv6-only', 'none'];
    const modes = ['routed', 'ndp', 'failed', 'none'];
    return {
      node_type: types.includes(c.node_type) ? c.node_type : 'none',
      ipv4_addresses: Array.isArray(c.ipv4_addresses) ? c.ipv4_addresses.filter((x: unknown) => isPublic4(String(x))).slice(0, 1024).map(String) : [],
      ipv6_prefix: normalizePrefix(String(c.ipv6_prefix ?? '')),
      ipv6_mode: modes.includes(c.ipv6_mode) ? c.ipv6_mode : 'none',
      ipv6_gateway: c.ipv6_gateway && net.isIPv6(String(c.ipv6_gateway).split('%')[0]) ? String(c.ipv6_gateway).slice(0, 60) : null,
      ipv6_repaired: !!c.ipv6_repaired,
      ipv6_reason: ['filtered', 'no_ipv6'].includes(c.ipv6_reason) ? c.ipv6_reason : '',
      smtp_blocked: !!c.smtp_blocked,
      smtp_firewall: !!c.smtp_firewall,
    };
  }

  // ───────────────────────────── supervision ─────────────────────────────

  private async refreshPanelIps() {
    const ips = await this.panel.publicIps();
    if (ips.length && JSON.stringify(ips) !== JSON.stringify(this.panelIps)) {
      this.panelIps = ips;
      for (const n of Object.values(this.store.data.nodes)) n.configVersion += 1;
      this.logger.log(`IP publiques du panel : ${ips.join(', ')}`);
    }
    this.panelIpsAt = Date.now();
  }

  private async tick() {
    if (Date.now() - this.panelIpsAt > 3600_000 || (!this.panelIps.length && Date.now() - this.panelIpsAt > 60_000)) await this.refreshPanelIps();
    // Catégories supprimées à la main dans le panel (toutes les 5 min).
    if (Date.now() - this.poolsCheckAt > 300_000) {
      this.poolsCheckAt = Date.now();
      const pools = await this.panel.pools().catch(() => null);
      if (pools) for (const n of Object.values(this.store.data.nodes)) if (n.category && !pools.includes(n.category)) {
        n.category = null;
        n.sync = { at: Date.now(), ok: false, total: 0, message: 'Catégorie supprimée dans le panel', sig: '' };
        this.store.persist();
      }
    }
    // Passage hors ligne : les IP de la node ne sont plus choisies par le moteur.
    for (const n of Object.values(this.store.data.nodes)) {
      if (n.install && n.install.expiresAt < Date.now() - 86_400_000) n.install = null;
    }
    // Installations sans nouvelles depuis 20 min (serveur coupé…) ou échouées depuis 10 min : retirées.
    for (const [k, v] of Object.entries(this.store.data.installs ?? {})) {
      if (Date.now() - v.updatedAt > (v.status === 'failed' ? 10 : 20) * 60_000) {
        delete this.store.data.installs![k];
        this.store.persist();
      }
    }
    for (const n of Object.values(this.store.data.nodes)) {
      // Toutes les 2 min, l'état des lignes est réaffirmé même sans changement : le moteur du panel peut avoir marqué une ligne
      // hors service après des échecs passagers ; c'est l'addon (node en ligne ou non) qui fait foi.
      void this.syncNode(n, !n.sync || Date.now() - n.sync.at > 120_000);
    }
  }

  // ───────────────────────────── sauvegarde ─────────────────────────────

  defaults() {
    return DEFAULT_SETTINGS;
  }
}
