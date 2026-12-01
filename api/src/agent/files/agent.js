/* eslint-disable */
'use strict';
/**
 * UHQ Node Agent — tourne dans un conteneur Docker sur le serveur de la node (réseau de l'hôte, privilégié).
 *  - S'inscrit UNE fois auprès de l'addon Nodes avec un jeton d'installation à usage unique, puis s'authentifie avec son secret.
 *  - Reste connecté : battement toutes les 5 s (stats, IP, résultats) → reçoit sa configuration et ses commandes.
 *  - Prépare le réseau : IPv4 supplémentaires, préfixe IPv6 /64 entier utilisable (route locale + liaison non locale, NDP si besoin).
 *  - Sert un proxy HTTP (CONNECT + requêtes absolues) authentifié, limité aux IP du panel, qui SORT par l'IP demandée.
 * Aucune dépendance npm : Node.js seul.
 */
const AGENT_VERSION = '1.8.0';
// Résolutions DNS / sockets : la réserve de fils de libuv (4 par défaut) limitait le nombre de connexions ouvertes en parallèle.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '64';

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const https = require('https');
const dns = require('dns');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DATA = '/data';
const STATE_FILE = `${DATA}/agent.json`;
const ENROLL_FILE = `${DATA}/enroll.json`;
const CONFIG_FILE = `${DATA}/config.json`; // dernière configuration reçue : au redémarrage, le réseau est préparé UNE fois, directement avec elle
const STARTED_AT = Date.now();
let settling = true; // préparation du réseau en cours (badge « configuration » du panel)
const HOST_DATA = process.env.HOST_DATA || '/opt/uhq-node';
const CONTAINER = 'uhq-node';

// ───────────────────────────── utilitaires ─────────────────────────────

const logs = [];
function log(level, msg) {
  const line = `${new Date().toISOString()} ${level} ${msg}`;
  console.log(line);
  logs.push({ at: Date.now(), level, msg: String(msg).slice(0, 500) });
  if (logs.length > 200) logs.splice(0, logs.length - 200);
}
let logSentAt = 0; // horodatage du dernier journal envoyé à l'addon

function sh(cmd, args, input, timeout = 20000) {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() }),
    );
    if (input != null) {
      // La commande peut se terminer avant d'avoir tout lu (erreur) : sans ce gestionnaire, EPIPE devenait une exception.
      p.stdin.on('error', () => {});
      p.stdin.end(input);
    }
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, obj) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function writeSysctl(key, value) {
  try {
    fs.writeFileSync(`/proc/sys/${key.replace(/\./g, '/')}`, String(value));
    return true;
  } catch (e) {
    log('warn', `sysctl ${key}=${value} : ${e.message}`);
    return false;
  }
}

/** Requête JSON vers l'addon (https ou http). */
function call(base, path, body, secret, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(base.replace(/\/+$/, '') + path);
    const lib = u.protocol === 'https:' ? https : http;
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = lib.request(
      u,
      {
        method: data ? 'POST' : 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': `uhq-node-agent/${AGENT_VERSION}`,
          ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          if (res.statusCode >= 400) return reject(Object.assign(new Error(`HTTP ${res.statusCode} ${raw.toString('utf8').slice(0, 200)}`), { status: res.statusCode }));
          const type = String(res.headers['content-type'] || '');
          if (type.includes('json')) {
            try {
              return resolve(JSON.parse(raw.toString('utf8')));
            } catch (e) {
              return reject(e);
            }
          }
          resolve(raw);
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** GET http(s) simple, en sortant éventuellement par une adresse locale précise (tests de sortie). */
function fetchText(url, localAddress, family, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'GET', timeout: timeoutMs, localAddress, family, headers: { 'User-Agent': 'uhq-node-agent' } }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve(s.trim()));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

// ───────────────────────────── IPv6 (préfixes /48 à /64) ─────────────────────────────

/** Adresse IPv6 → 8 groupes de 16 bits. */
function v6groups(addr) {
  const a = String(addr).split('%')[0];
  if (a.includes('.')) return null;
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = a.includes('::') ? 8 - h.length - t.length : 0;
  const g = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((x) => parseInt(x || '0', 16));
  return g.length === 8 && g.every((x) => x >= 0 && x <= 0xffff) ? g : null;
}
const v6big = (addr) => {
  const g = v6groups(addr);
  return g ? g.reduce((acc, x) => (acc << 16n) | BigInt(x), 0n) : null;
};
const bigv6 = (b) => {
  const g = [];
  for (let i = 7; i >= 0; i--) g.push(Number((b >> BigInt(i * 16)) & 0xffffn).toString(16));
  return g.join(':');
};
/** Préfixe { base, len } normalisé (bits hors préfixe à zéro). */
function makePrefix(addr, len) {
  const b = v6big(addr);
  if (b == null || !(len >= 32 && len <= 64)) return null;
  const host = 128n - BigInt(len);
  return { base: (b >> host) << host, len };
}
const prefixStr = (p) => (p ? `${bigv6(p.base).replace(/(^|:)0(:0)+$/, '$1:').replace(/:{3,}/, '::')}/${p.len}` : null);
function randomInPrefix(p) {
  const host = 128n - BigInt(p.len);
  let r = BigInt('0x' + crypto.randomBytes(16).toString('hex')) & ((1n << host) - 1n);
  if (r < 2n) r += 2n; // jamais l'adresse « réseau » ni ::1
  return bigv6(p.base | r);
}
function inPrefix(addr, p) {
  if (!p) return false;
  const b = v6big(addr);
  const host = 128n - BigInt(p.len);
  return b != null && b >> host === p.base >> host;
}

// ───────────────────────────── état ─────────────────────────────

let state = readJson(STATE_FILE); // { base, nodeId, secret }
let config = null; // poussée par l'addon
let net4 = []; // IPv4 utilisables pour sortir
let v6prefix = null; // { base, len }
let v6mode = 'none'; // routed | ndp | failed | none
let v6set = new Set(); // adresses IPv6 listées (repli NDP sans ndppd)
let v6gateway = null;
let v6repaired = false;
let smtpFirewall = false;
let ndppd = null; // processus ndppd (mode « sur le lien »)
let publicIpv4 = null;
let publicIpv6 = null;
let iface = null;
const results = [];
const counters = { active: 0, total: 0, rx: 0, tx: 0, refused: 0, errors: 0, smtp: 0 };
let server = null;
let serverPort = null;
let netKey = '';
const SMTP_PORTS = new Set([25, 465, 587]);
/** Réglages avancés poussés par le panel (valeurs par défaut si absents). */
const adv = () => Object.assign({ v6Mode: 'auto', prefixLen: 0, refresh: true, warmupSec: 8, refreshBatch: 2000, maxConns: 0, maxMbps: 0, blockedHosts: [], blockedPorts: [] }, (config && config.adv) || {});
/** Destination interdite par la liste de la node (domaine et sous-domaines, IP, ou port). */
function blockedDest(host, port) {
  const a = adv();
  if ((a.blockedPorts || []).includes(port)) return true;
  const h = String(host).toLowerCase().replace(/\.$/, '');
  return (a.blockedHosts || []).some((b) => h === b || h.endsWith(`.${b}`));
}
/** Limiteur de débit commun à toute la node (seau à jetons, par sens). */
const buckets = { up: { tokens: 0, at: 0 }, down: { tokens: 0, at: 0 } };
function takeTokens(dir, n) {
  const mbps = adv().maxMbps;
  if (!mbps) return 0;
  const rate = (mbps * 1e6) / 8; // octets par seconde
  const b = buckets[dir];
  const now = Date.now();
  b.tokens = Math.min(rate, b.tokens + ((now - b.at) / 1000) * rate);
  b.at = now;
  b.tokens -= n;
  return b.tokens >= 0 ? 0 : Math.ceil((-b.tokens / rate) * 1000);
}

function defaultIface() {
  try {
    const route = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1);
    for (const l of route) {
      const p = l.trim().split(/\s+/);
      if (p[1] === '00000000' && p[0]) return p[0];
    }
  } catch {}
  try {
    // IPv6 seul : interface de la route par défaut IPv6.
    for (const l of fs.readFileSync('/proc/net/ipv6_route', 'utf8').split('\n')) {
      const p = l.trim().split(/\s+/);
      if (p[0] === '00000000000000000000000000000000' && p[1] === '00' && p[9] && p[9] !== 'lo') return p[9];
    }
  } catch {}
  return Object.keys(os.networkInterfaces()).find((n) => n !== 'lo' && !/^(docker|br-|veth|uvpn)/.test(n)) || 'eth0';
}

function isPublic4(ip) {
  const [a, b] = ip.split('.').map(Number);
  if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  return true;
}
/** IPv6 publique (2000::/3) : exclut lien-local, ULA (fc00::/7, dont fd00::), loopback, documentation. */
function isGlobal6(ip) {
  const g = v6groups(ip);
  if (!g) return false;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  return (g[0] & 0xe000) === 0x2000;
}

/** IPv4 publiques et adresses IPv6 globales (avec leur longueur de préfixe) des interfaces physiques. */
function scanInterfaces() {
  const v4 = [];
  const v6 = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (name === 'lo' || /^(docker|br-|veth|uvpn|virbr|tun|wg)/.test(name)) continue;
    for (const a of list || []) {
      if (a.internal) continue;
      if (a.family === 'IPv4' && isPublic4(a.address)) v4.push(a.address);
      if (a.family === 'IPv6' && isGlobal6(a.address)) v6.push({ address: a.address, len: Number(String(a.cidr || '').split('/')[1]) || 64 });
    }
  }
  return { v4: [...new Set(v4)], v6 };
}

/** Préfixe à utiliser : imposé par l'admin, sinon le plus large (/48 > /56 > /64) parmi ceux des interfaces (≥ /64 → /64). */
function pickPrefix(scan, forced) {
  if (forced) {
    const [addr, l] = String(forced).split('/');
    const p = makePrefix(addr.endsWith('::') ? addr + '1' : addr, Number(l) || 64);
    if (p) return p;
  }
  const cands = scan.v6.map((a) => makePrefix(a.address, Math.min(64, Math.max(48, a.len)))).filter(Boolean);
  cands.sort((x, y) => x.len - y.len);
  return cands[0] || null;
}

const hasDefault6 = async () => (await sh('ip', ['-6', 'route', 'show', 'default'])).out.trim().length > 0;

/** IPv6 sans route par défaut : on accepte les annonces de routeur (accept_ra=2), puis repli sur la passerelle usuelle fe80::1. */
async function repairIpv6() {
  v6repaired = false;
  v6gateway = null;
  if (!(await hasDefault6())) {
    writeSysctl(`net.ipv6.conf.${iface}.accept_ra`, 2);
    writeSysctl(`net.ipv6.conf.${iface}.autoconf`, 1);
    for (let i = 0; i < 10 && !(await hasDefault6()); i++) await new Promise((r) => setTimeout(r, 1000));
    if (!(await hasDefault6())) {
      const r = await sh('ip', ['-6', 'route', 'add', 'default', 'via', 'fe80::1', 'dev', iface]);
      if (!r.ok) log('warn', `IPv6 : aucune passerelle (ni annonce de routeur, ni fe80::1) : ${r.out}`);
    }
    v6repaired = await hasDefault6();
    if (v6repaired) log('info', 'IPv6 : route par défaut réparée.');
  }
  const m = /via (\S+)/.exec((await sh('ip', ['-6', 'route', 'show', 'default'])).out);
  v6gateway = m ? m[1] : null;
}

/** Sort-on en IPv6 avec l'adresse source `addr` ? Deux services de test (si l'un est indisponible) ; renvoie aussi la raison d'un échec. */
async function probe6(addr) {
  let why = '';
  for (const url of ['http://api6.ipify.org', 'http://ipv6.icanhazip.com']) {
    try {
      const ip = (await fetchText(url, addr, 6, 5000)).trim();
      // Seule la sortie avec CETTE adresse compte : une réponse vue depuis l'adresse principale (même préfixe) serait un faux succès.
      if (net.isIPv6(ip) && v6big(ip) === v6big(addr)) return { ok: true, why: '' };
      why = `sortie vue comme ${ip}`;
    } catch (e) {
      why = e.code || e.message;
    }
  }
  return { ok: false, why };
}

let v6assigned = false;
let v6reason = ''; // filtered (seule l'adresse principale sort) | no_ipv6 (rien ne sort) | ''
const ASSIGNED_FILE = `${DATA}/assigned6.json`;
const NDPPD_CONF = `${DATA}/ndppd.conf`;
const PREFIX_FILE = `${DATA}/prefix6.json`; // dernier préfixe qui a fonctionné : essayé en premier (sinon /48 et /64 alternent à chaque nouvelle liste du panel)
/** Retire les adresses posées sur l'interface par le repli « adresses posées ». */
async function removeAssigned(list) {
  // Par paquets de 500 avec une pause : retirer des milliers d'adresses d'un coup saturait le noyau et systemd-resolved (serveur figé, SSH injoignable).
  for (let i = 0; i < list.length; i += 500) {
    await sh('ip', ['-6', '-force', '-batch', '-'], list.slice(i, i + 500).map((a) => `addr del ${a}/128 dev ${iface || defaultIface()}`).join('\n') + '\n', 120000);
    await new Promise((r) => setTimeout(r, 300));
  }
  v6assigned = false;
  try {
    fs.unlinkSync(ASSIGNED_FILE);
  } catch {}
}
/** Au démarrage : retire les adresses posées par un agent précédent arrêté sans nettoyage (liste mémorisée sur disque). */
async function cleanLeftovers() {
  const prev = readJson(ASSIGNED_FILE);
  const set = new Set(Array.isArray(prev) ? prev.filter((a) => net.isIPv6(String(a))) : []);
  // Restes non mémorisés (agent coupé pendant une pose) : toute /128 « nodad » de l'interface vient de l'agent.
  const out = (await sh('ip', ['-6', '-o', 'addr', 'show', 'dev', iface || defaultIface(), 'scope', 'global'], null, 60000)).out;
  for (const line of out.split('\n')) {
    const m = /inet6 ([0-9a-f:]+)\/128 .*nodad/i.exec(line);
    if (m) set.add(m[1]);
  }
  if (set.size) {
    log('info', `IPv6 : retrait de ${set.size} adresses posées précédemment (par paquets, sans surcharger le serveur).`);
    await removeAssigned([...set]);
  }
}

/** Réglages de l'HÔTE (conteneur lancé avec --pid host) : systemd-resolved surveille chaque adresse des interfaces pour LLMNR / mDNS
 *  et monte à 100 % de CPU avec des milliers d'adresses IPv6 → ces deux fonctions, inutiles sur un serveur, sont coupées. */
let hostTuned = false;
async function tuneHost() {
  if (hostTuned) return;
  hostTuned = true;
  const script =
    "if systemctl is-active --quiet systemd-resolved 2>/dev/null && [ ! -f /etc/systemd/resolved.conf.d/99-uhq.conf ]; then " +
    "mkdir -p /etc/systemd/resolved.conf.d && printf '[Resolve]\\nLLMNR=no\\nMulticastDNS=no\\n' > /etc/systemd/resolved.conf.d/99-uhq.conf && " +
    "systemctl restart systemd-resolved && echo resolved; fi";
  const r = await sh('nsenter', ['-t', '1', '-m', '-u', '-i', '-n', '-p', '--', 'sh', '-c', script], null, 30000);
  if (r.ok && r.out.includes('resolved')) log('info', 'Hôte : LLMNR et mDNS de systemd-resolved coupés (évite la surcharge avec des milliers d\'adresses IPv6).');
  else if (!r.ok && !/No such process|Operation not permitted|cannot open/i.test(r.out)) log('warn', `Hôte : réglage de systemd-resolved impossible (${r.out.slice(0, 120)}).`);
}

/** Essaie un préfixe : routé, puis ndppd, puis adresses posées sur l'interface. true = une méthode fonctionne (v6mode est réglé). */
async function tryPrefix(p) {
  const r = await sh('ip', ['-6', 'route', 'replace', 'local', prefixStr(p), 'dev', 'lo']);
  if (!r.ok) log('warn', `route locale IPv6 : ${r.out}`);
  const mode = adv().v6Mode;
  const p1 = mode === 'auto' || mode === 'routed' ? await probe6(randomInPrefix(p)) : { ok: false, why: `méthode « ${mode} » imposée` };
  if (p1.ok) {
    v6mode = 'routed';
    log('info', `IPv6 : préfixe ${prefixStr(p)} routé — toutes les adresses sont utilisables.`);
    return true;
  }
  log('info', `IPv6 : ${prefixStr(p)} non routé (${p1.why}) — essai en mode « sur le lien » avec ndppd.`);
  if (mode === 'routed') return false;
  const nd = mode === 'assigned' ? false : await startNdppd();
  const p2 = nd ? await probe6(randomInPrefix(p)) : { ok: false, why: 'ndppd ne démarre pas' };
  if (p2.ok) {
    v6mode = 'ndp';
    log('info', `IPv6 : préfixe ${prefixStr(p)} sur le lien — ndppd actif, toutes les adresses sont utilisables.`);
    return true;
  }
  stopNdppd();
  if (mode === 'ndppd') return false;
  // Repli : adresses posées sur l'interface (/128, sans détection de doublon) ; le noyau répond lui-même aux demandes de voisinage.
  // Sans liste encore reçue pour ce préfixe, 4 adresses d'essai (la liste du panel suivra une fois le préfixe connu).
  const list = v6set.size ? [...v6set] : Array.from({ length: 4 }, () => randomInPrefix(p));
  log('info', `IPv6 : ndppd sans effet (${p2.why}) — essai avec des adresses posées sur ${iface}.`);
  try {
    writeJson(ASSIGNED_FILE, list);
  } catch {}
  // 1) Méthode testée sur 4 adresses seulement (rapide et fiable) ; 2) si elle marche, toute la liste est posée par paquets de 2000
  //    (avant : une seule commande pour 50 000 adresses, coupée au bout de 20 s → adresses à moitié posées, test raté, boucle /48 ↔ /64).
  const sample = list.slice(0, 4);
  await addAssigned(sample);
  await new Promise((res) => setTimeout(res, 2500));
  let p3 = { ok: false, why: '' };
  for (let i = 0; i < 3 && !p3.ok; i++) p3 = await probe6(sample[i % sample.length]);
  if (p3.ok && list.length > sample.length) {
    const n = await addAssigned(list.slice(sample.length));
    log('info', `IPv6 : ${n + sample.length} adresses posées sur ${iface}.`);
  }
  if (p3.ok) {
    v6mode = 'ndp';
    v6set = new Set(list);
    v6set.listedOnly = true;
    v6assigned = true;
    log('info', `IPv6 : ${list.length} adresses posées sur ${iface} — elles sont utilisables (le reste du préfixe ne l'est pas).`);
    return true;
  }
  log('warn', `IPv6 : ${prefixStr(p)} — même posées sur l'interface, les adresses ne sortent pas (${p3.why}).`);
  await removeAssigned(list);
  return false;
}

/** Pose des adresses /128 sur l'interface par paquets de 2000 (2 min max par paquet, aucun délai global). */
async function addAssigned(addrs) {
  let done = 0;
  for (let i = 0; i < addrs.length; i += 2000) {
    const part = addrs.slice(i, i + 2000);
    const b = await sh('ip', ['-6', '-force', '-batch', '-'], part.map((a) => `addr replace ${a}/128 dev ${iface} nodad`).join('\n') + '\n', 120000);
    if (!b.ok && b.out) log('warn', `IPv6 : ajout des adresses sur ${iface} : ${b.out.slice(0, 200)}`);
    done += part.length;
  }
  return done;
}

/** Diagnostic réseau détaillé (bouton du panel) : état du système, puis chaque méthode de sortie IPv6 testée et sa raison. */
async function diagnose() {
  const out = [];
  const add = (title, text) => out.push(`${title} : ${String(text || '—').replace(/\s+/g, ' ').trim().slice(0, 400)}`);
  add('Interface', iface);
  add('IPv6 (interface)', (await sh('ip', ['-6', '-o', 'addr', 'show', 'dev', iface, 'scope', 'global'])).out.split('\n').slice(0, 4).map((l) => l.split(/\s+/)[3]).join(' '));
  add('Route par défaut IPv6', (await sh('ip', ['-6', 'route', 'show', 'default'])).out);
  add('Route locale du préfixe', (await sh('ip', ['-6', 'route', 'show', 'table', 'local', 'type', 'local', 'dev', 'lo'])).out.split('\n').filter((l) => l.includes('/')).join(' '));
  for (const k of ['net.ipv6.ip_nonlocal_bind', 'net.ipv6.conf.all.forwarding', `net.ipv6.conf.${iface}.accept_ra`, 'net.ipv6.conf.all.proxy_ndp']) {
    try {
      add(k, fs.readFileSync(`/proc/sys/${k.replace(/\./g, '/')}`, 'utf8'));
    } catch (e) {
      add(k, e.message);
    }
  }
  add('ndppd', ndppd ? `actif (pid ${ndppd.pid})` : 'arrêté');
  add('Mode actuel', `${v6mode}${v6set.listedOnly ? ' (adresses listées)' : ''}`);
  if (publicIpv6) add(`Sortie avec l'adresse principale ${publicIpv6}`, JSON.stringify(await probe6(publicIpv6)));
  if (v6prefix) {
    const rnd = randomInPrefix(v6prefix);
    add(`Sortie avec une adresse au hasard ${rnd}`, JSON.stringify(await probe6(rnd)));
  }
  for (const l of out) log('info', `[diagnostic] ${l}`);
  return out;
}

function stopNdppd() {
  if (ndppd) {
    try {
      ndppd.kill('SIGTERM');
    } catch {}
    ndppd = null;
  }
}

/** Mode « sur le lien » : ndppd répond aux sollicitations de voisinage pour TOUT le préfixe. */
async function startNdppd() {
  stopNdppd();
  const conf = `proxy ${iface} {\n  router no\n  timeout 500\n  ttl 30000\n  rule ${prefixStr(v6prefix)} {\n    static\n  }\n}\n`;
  // Dans le dossier de données de l'agent (pas /tmp, partagé) ; fichier réservé à root.
  fs.writeFileSync(NDPPD_CONF, conf, { mode: 0o600 });
  writeSysctl('net.ipv6.conf.all.proxy_ndp', 1);
  writeSysctl(`net.ipv6.conf.${iface}.proxy_ndp`, 1);
  const { spawn } = require('child_process');
  try {
    ndppd = spawn('ndppd', ['-c', NDPPD_CONF], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    log('warn', `ndppd : ${e.message}`);
    return false;
  }
  ndppd.on('exit', (code) => {
    if (ndppd) log('warn', `ndppd arrêté (code ${code}).`);
    ndppd = null;
  });
  ndppd.stderr.on('data', (d) => log('warn', `ndppd : ${String(d).trim().slice(0, 200)}`));
  await new Promise((r) => setTimeout(r, 1500));
  return !!ndppd;
}

/** Chaîne pare-feu dédiée : SMTP sortant (25, 465, 587) refusé depuis les IP de la node uniquement. */
async function applySmtpFirewall() {
  let ok = true;
  for (const [bin, sources] of [
    ['iptables', net4],
    ['ip6tables', v6prefix ? [prefixStr(v6prefix)] : []],
  ]) {
    await sh(bin, ['-N', 'UHQ_NODE_SMTP']);
    await sh(bin, ['-F', 'UHQ_NODE_SMTP']);
    for (const src of sources) {
      const r = await sh(bin, ['-A', 'UHQ_NODE_SMTP', '-s', src, '-p', 'tcp', '-m', 'multiport', '--dports', '25,465,587', '-j', 'REJECT']);
      if (!r.ok) ok = false;
    }
    if (!(await sh(bin, ['-C', 'OUTPUT', '-j', 'UHQ_NODE_SMTP'])).ok) {
      const r = await sh(bin, ['-I', 'OUTPUT', '1', '-j', 'UHQ_NODE_SMTP']);
      if (!r.ok) ok = false;
    }
  }
  smtpFirewall = ok;
  if (!ok) log('warn', 'Pare-feu SMTP : règles iptables / ip6tables incomplètes (le blocage applicatif du proxy reste actif).');
}

async function removeSmtpFirewall() {
  for (const bin of ['iptables', 'ip6tables']) {
    await sh(bin, ['-D', 'OUTPUT', '-j', 'UHQ_NODE_SMTP']);
    await sh(bin, ['-F', 'UHQ_NODE_SMTP']);
    await sh(bin, ['-X', 'UHQ_NODE_SMTP']);
  }
  smtpFirewall = false;
}

function nodeType() {
  const v4 = !!publicIpv4 || net4.some(isPublic4);
  const v6 = v6mode === 'routed' || v6mode === 'ndp';
  return v4 && v6 ? 'dual-stack' : v6 ? 'ipv6-only' : v4 ? 'ipv4-only' : 'none';
}

/** Capacités envoyées au panel (inscription + chaque battement). */
function capabilities() {
  return {
    node_type: nodeType(),
    ipv4_addresses: net4.filter(isPublic4),
    public_ipv4: publicIpv4,
    ipv6_prefix: prefixStr(v6prefix),
    ipv6_prefix_len: v6prefix ? v6prefix.len : null,
    ipv6_mode: v6mode,
    ipv6_gateway: v6gateway,
    ipv6_repaired: v6repaired,
    ipv6_reason: v6reason,
    public_ipv6: publicIpv6,
    smtp_blocked: true,
    smtp_firewall: smtpFirewall,
    iface,
  };
}

// ───────────────────────────── réseau ─────────────────────────────

/** Prépare tout le réseau : réappliqué à CHAQUE démarrage du conteneur (c'est la persistance : Docker relance l'agent au boot). */
/** Réglages noyau pour des dizaines de milliers d'adresses et de connexions (table de voisins, routes, ports, fichiers). */
function tuneKernel() {
  const set = [
    ['net.ipv6.neigh.default.gc_thresh1', 4096], ['net.ipv6.neigh.default.gc_thresh2', 65536], ['net.ipv6.neigh.default.gc_thresh3', 131072],
    ['net.ipv6.route.max_size', 262144], ['net.ipv6.conf.all.max_addresses', 0], [`net.ipv6.conf.${iface}.max_addresses`, 0],
    ['net.ipv4.ip_local_port_range', '1024 65535'], ['net.core.somaxconn', 65535], ['net.ipv4.tcp_max_syn_backlog', 65535],
    ['net.ipv4.tcp_fin_timeout', 15], ['net.ipv4.tcp_tw_reuse', 1], ['fs.file-max', 2097152],
  ];
  for (const [k, v] of set) {
    try {
      writeSysctl(k, v);
    } catch {}
  }
}

/** Préparations réseau mises en file (jamais deux à la fois) et SANS bloquer le battement de cœur : la node reste « en ligne »
 *  pendant qu'elle pose des dizaines de milliers d'adresses (avant : plusieurs minutes sans battement → « hors ligne »). */
let netQueue = Promise.resolve();
function queueNet() {
  settling = true;
  const run = netQueue.then(() => setupNetwork()).catch((e) => log('error', `Réseau : ${e.message}`));
  netQueue = run;
  run.finally(() => {
    if (netQueue === run) {
      settling = false;
      if (config) applyProxy();
    }
  });
  return run;
}

async function setupNetwork() {
  iface = defaultIface();
  await tuneHost().catch(() => {});
  const want = config || {};
  for (const ip of want.ipv4Extra || []) {
    if (!net.isIPv4(ip)) continue;
    const r = await sh('ip', ['-4', 'addr', 'add', `${ip}/32`, 'dev', iface]);
    if (!r.ok && !/exists/i.test(r.out)) log('warn', `IPv4 ${ip} : ${r.out}`);
  }
  const scan = scanInterfaces();
  net4 = scan.v4;
  publicIpv4 = await fetchText('http://api.ipify.org', undefined, 4).catch(() => null);
  if (publicIpv4 && !net.isIPv4(publicIpv4)) publicIpv4 = null;
  // Derrière un NAT (IP publique non portée par l'interface) : on sort par l'adresse de l'interface.
  if (net4.length === 0 && publicIpv4) {
    const any = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
    if (any) net4 = [any.address];
  }

  stopNdppd();
  if (v6assigned) await removeAssigned([...v6set]);
  await cleanLeftovers(); // adresses /128 laissées par un démarrage précédent interrompu (conteneur arrêté sans nettoyage)
  const scan6 = scanInterfaces().v6;
  // Adresse principale = une adresse réellement configurée (pas une /128 posée par l'agent).
  const main = scan6.find((a) => a.len < 128) || scan6[0] || null;
  publicIpv6 = main ? main.address : null;
  v6mode = 'none';
  v6reason = '';
  const forced = want.ipv6Prefix ? pickPrefix({ v6: [] }, want.ipv6Prefix) : null;
  const widest = forced || pickPrefix({ v6: scan6 }, null);
  v6prefix = widest;
  v6set = new Set((want.ipv6List || []).filter((a) => inPrefix(a, v6prefix)));
  if (v6prefix && want.ipv6Enabled !== false) {
    await repairIpv6();
    writeSysctl('net.ipv6.ip_nonlocal_bind', 1);
    tuneKernel();

    // 0) Témoin : l'adresse principale du serveur sort-elle en IPv6 ? Sinon, inutile d'aller plus loin (pas de route IPv6).
    let mainOk = false;
    if (publicIpv6) {
      const base = await probe6(publicIpv6);
      mainOk = base.ok;
      if (!base.ok) log('warn', `IPv6 : l'adresse principale ${publicIpv6} ne sort pas non plus (${base.why}) — connectivité IPv6 du serveur à vérifier.`);
    }
    // Préfixes candidats : celui imposé, sinon le plus large détecté (/48, /56…) puis le /64 de l'adresse principale.
    // Le /64 de l'adresse principale d'abord (cas de loin le plus courant chez les hébergeurs), puis le préfixe plus large détecté.
    let cands = [widest];
    if (!forced && main && widest.len < 64) cands = [makePrefix(main.address, 64), widest];
    const plen = adv().prefixLen;
    if (!forced && main && plen) cands = [makePrefix(main.address, plen)];
    const last = readJson(PREFIX_FILE);
    const lastIdx = last ? cands.findIndex((c) => prefixStr(c) === last.prefix) : -1;
    if (lastIdx > 0 && cands[lastIdx].len === 64) cands = [cands[lastIdx], ...cands.filter((_, i) => i !== lastIdx)];
    for (const cand of cands) {
      v6prefix = cand;
      v6set = new Set((want.ipv6List || []).filter((a) => inPrefix(a, cand)));
      if (await tryPrefix(cand)) {
        try {
          writeJson(PREFIX_FILE, { prefix: prefixStr(cand) });
        } catch {}
        break;
      }
      await sh('ip', ['-6', 'route', 'del', 'local', prefixStr(cand), 'dev', 'lo']);
    }
    if (v6mode === 'none') {
      v6mode = 'failed';
      v6prefix = cands[0] || widest;
      if (mainOk && adv().v6Mode !== 'auto') {
        v6reason = 'filtered';
        log('warn', `IPv6 : la méthode « ${adv().v6Mode} » imposée ne fonctionne pas sur ce serveur. Choisissez « Automatique » (ou une autre méthode) dans Configuration → Réglages avancés.`);
      } else if (mainOk) {
        v6reason = 'filtered';
        log('warn', `IPv6 : seule l'adresse principale ${publicIpv6} sort ; toute autre adresse du préfixe est bloquée, même posée sur l'interface. L'hébergeur filtre les adresses (anti-usurpation) : demandez-lui de router le préfixe vers ce serveur ou de lever ce filtrage. Nouvel essai automatique toutes les 30 min.`);
      } else {
        v6reason = 'no_ipv6';
        log('warn', `IPv6 : aucune sortie IPv6, même avec l'adresse principale. Vérifiez la connectivité IPv6 du serveur chez l'hébergeur.`);
      }
    }
  }
  await applySmtpFirewall();
  log('info', `Réseau : ${nodeType()} — ${net4.length} IPv4, IPv6 ${v6mode}${v6prefix ? ` (${prefixStr(v6prefix)})` : ''}.`);
}

async function teardownNetwork() {
  stopNdppd();
  await removeSmtpFirewall();
  if (v6prefix) await sh('ip', ['-6', 'route', 'del', 'local', prefixStr(v6prefix), 'dev', 'lo']);
  if (v6assigned) await removeAssigned([...v6set]);
  for (const ip of (config && config.ipv4Extra) || []) await sh('ip', ['-4', 'addr', 'del', `${ip}/32`, 'dev', iface || defaultIface()]);
}

// ───────────────────────────── proxy ─────────────────────────────

const allowed = () => new Set((config && config.allowIps) || []);

// ── Rotation : avec config.rotate, CHAQUE connexion sort par une autre adresse (identifiants -v4 / -v6 ET lignes par IP). ──
let rot4 = 0;
let rot6 = []; // file des adresses listées : la prochaine est celle qui n'a pas servi depuis le plus longtemps
const inUse = new Map(); // adresse → connexions ouvertes
const usedV6 = new Set(); // adresses posées déjà utilisées, à remplacer (mode « adresses posées »)
function nextV4() {
  rot4 = (rot4 + 1) % Math.max(1, net4.length);
  return net4[rot4];
}
function nextV6(whole) {
  if (whole) return randomInPrefix(v6prefix);
  if (!rot6.length) rot6 = [...v6set];
  if (!rot6.length) return null;
  for (let k = 0; k < 20; k++) {
    const ip = rot6.shift();
    rot6.push(ip);
    if (!isBadV6(ip) || k === 19) return ip;
  }
  return null;
}
/** Mode « adresses posées » + rotation : toutes les 3 s, les adresses utilisées (et libres) sont remplacées par des neuves du préfixe. */
let refreshing = false;
async function refreshUsed() {
  if (refreshing || !config || !config.rotate || !adv().refresh || !v6assigned || !usedV6.size) return;
  refreshing = true;
  try {
    const old = [...usedV6].filter((a) => !inUse.get(a)).slice(0, adv().refreshBatch || 2000);
    if (!old.length) return;
    const fresh = old.map(() => randomInPrefix(v6prefix));
    const dev = iface || defaultIface();
    const cmds = [...fresh.map((a) => `addr replace ${a}/128 dev ${dev} nodad`), ...old.map((a) => `addr del ${a}/128 dev ${dev}`)];
    await sh('ip', ['-6', '-force', '-batch', '-'], cmds.join('\n') + '\n');
    for (const a of old) {
      usedV6.delete(a);
      v6set.delete(a);
    }
    // Une adresse toute neuve n'est utilisée qu'après 8 s : le routeur de l'hébergeur doit d'abord la découvrir (NDP).
    rot6 = rot6.filter((a) => v6set.has(a));
    setTimeout(() => {
      for (const a of fresh) v6set.add(a);
      rot6 = rot6.concat(fresh);
    }, adv().warmupSec * 1000).unref();
    try {
      writeJson(ASSIGNED_FILE, [...v6set]);
    } catch {}
  } finally {
    refreshing = false;
  }
}
setInterval(() => void refreshUsed().catch(() => {}), 3000).unref();

// ── Cache DNS (c-ares, asynchrone) : évite une résolution système par connexion. ──
const resolver = new dns.Resolver({ timeout: 3000, tries: 2 });
const dnsCache = new Map();
function resolveCached(host, family) {
  if (net.isIP(host)) return Promise.resolve(net.isIP(host) === family ? host : null);
  const key = `${family}|${host}`;
  const hit = dnsCache.get(key);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.list.length ? hit.list[Math.floor(Math.random() * hit.list.length)] : null);
  return new Promise((resolve) => {
    const fn = family === 6 ? 'resolve6' : 'resolve4';
    resolver[fn](host, { ttl: true }, (err, recs) => {
      if (err && err.code !== 'ENODATA' && err.code !== 'ENOTFOUND') {
        // Résolveur injoignable : repli sur la résolution système.
        return dns.lookup(host, { family }, (e2, a) => resolve(e2 ? null : a));
      }
      const list = (recs || []).map((r) => r.address);
      const ttl = Math.min(300, Math.max(30, ...(recs || []).map((r) => r.ttl || 0)));
      dnsCache.set(key, { list, exp: Date.now() + ttl * 1000 });
      if (dnsCache.size > 20000) dnsCache.clear();
      resolve(list.length ? list[Math.floor(Math.random() * list.length)] : null);
    });
  });
}

/** Choisit l'adresse de sortie d'après l'identifiant : base, base-v4, base-v6, base-ip-<ip> (IPv6 : ":" remplacés par "_"). */
function egressFor(username) {
  const base = config.user;
  const rotate = !!config.rotate;
  // Tout le préfixe est utilisable en mode routé et avec ndppd ; seulement les adresses listées en repli NDP.
  const whole = v6mode === 'routed' || (v6mode === 'ndp' && !v6set.listedOnly);
  const v6ok = (ip) => (whole ? inPrefix(ip, v6prefix) : v6mode === 'ndp' && v6set.has(ip));
  if (username === base) {
    // Identifiant de base : IPv4 au hasard (node IPv6 seule : IPv6 au hasard).
    if (net4.length) return { ip: net4[Math.floor(Math.random() * net4.length)], family: 4 };
    username = `${base}-v6`;
  }
  const v6any = whole || (v6mode === 'ndp' && v6set.size > 0);
  if (username === `${base}-v4`) return net4.length ? { ip: nextV4(), family: 4 } : null;
  if (username === `${base}-v6`) return v6any ? { ip: nextV6(whole), family: 6 } : null;
  const pre = `${base}-ip-`;
  if (!username.startsWith(pre)) return null;
  const ip = username.slice(pre.length).replace(/_/g, ':');
  if (net.isIPv4(ip)) {
    if (rotate && net4.length) return { ip: nextV4(), family: 4 };
    return net4.includes(ip) ? { ip, family: 4 } : null;
  }
  if (net.isIPv6(ip)) {
    // Rotation : la ligne n'est qu'un emplacement, chaque connexion prend l'adresse suivante (jamais deux fois de suite la même).
    if (rotate && v6any) return { ip: nextV6(whole), family: 6 };
    if (v6ok(ip)) return { ip, family: 6 };
  }
  return null;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function deny(sock, code, text) {
  counters.refused += 1;
  try {
    sock.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
  setTimeout(() => sock.destroy(), 1000).unref();
}

/** Ouvre la connexion vers la cible en sortant par `egress` (repli IPv4 si la cible n'a pas d'IPv6 et que c'est permis). */
function dial(host, port, egress) {
  return new Promise((resolve, reject) => {
    const tryFamily = (family, localAddress) => {
      resolveCached(host, family).then((address) => {
        if (!address) {
          if (family === 6 && config.v6FallbackV4 !== false && net4.length) return tryFamily(4, net4[0]);
          return reject(new Error(`pas d'adresse IPv${family} pour ${host}`));
        }
        // Jamais vers le serveur lui-même ni son réseau privé (loopback, RFC 1918, ULA, lien local, CGNAT, multicast).
        if (net.isIPv4(address) ? !isPublic4(address) : !isGlobal6(address)) return reject(new Error('destination interdite'));
        const up = net.connect({ host: address, port, localAddress, family });
        up.setNoDelay(true);
        if (family === 6) {
          inUse.set(localAddress, (inUse.get(localAddress) || 0) + 1);
          if (v6assigned && config.rotate && adv().refresh) usedV6.add(localAddress);
          up.once('close', () => {
            const n = (inUse.get(localAddress) || 1) - 1;
            if (n > 0) inUse.set(localAddress, n);
            else inUse.delete(localAddress);
          });
        }
        const t = setTimeout(() => up.destroy(new Error('timeout')), family === 6 ? 5000 : 10000);
        up.once('connect', () => {
          clearTimeout(t);
          resolve(up);
        });
        up.once('error', (e) => {
          clearTimeout(t);
          reject(e);
        });
      });
    };
    tryFamily(egress.family, egress.ip);
  });
}

/** Adresses IPv6 qui viennent d'échouer : écartées 10 min de la rotation. */
const badV6 = new Map();
/** Connexion sortante robuste : une adresse IPv6 qui ne répond pas est aussitôt remplacée par une autre (3 essais), puis par l'adresse principale. */
async function dialRobust(host, port, egress, pinned) {
  if (egress.family !== 6) return dial(host, port, egress);
  // Ligne par IP sans rotation : l'adresse est imposée, un seul nouvel essai sur la même adresse.
  if (pinned) return dial(host, port, egress).catch(() => dial(host, port, egress));
  let last;
  const tried = new Set();
  let cur = egress;
  for (let i = 0; i < 4; i++) {
    tried.add(cur.ip);
    try {
      return await dial(host, port, cur);
    } catch (e) {
      last = e;
      if (/pas d'adresse|destination interdite/.test(String(e && e.message))) throw e;
      badV6.set(cur.ip, Date.now());
    }
    let next = null;
    const whole = v6mode === 'routed' || (v6mode === 'ndp' && !v6set.listedOnly);
    for (let k = 0; k < 5 && !next; k++) {
      const c = nextV6(whole);
      if (c && !tried.has(c) && !isBadV6(c)) next = c;
    }
    if (!next && i === 2 && publicIpv6 && !tried.has(publicIpv6)) next = publicIpv6;
    if (!next) break;
    cur = { ip: next, family: 6 };
  }
  throw last || new Error('aucune adresse IPv6 joignable');
}
function isBadV6(ip) {
  const t = badV6.get(ip);
  if (!t) return false;
  if (Date.now() - t > 600000) {
    badV6.delete(ip);
    return false;
  }
  return true;
}

function pipeCounted(a, b) {
  a.on('data', (c) => {
    counters.tx += c.length;
    const w = takeTokens('up', c.length);
    if (w) {
      a.pause();
      setTimeout(() => a.resume(), w);
    }
  });
  b.on('data', (c) => {
    counters.rx += c.length;
    const w = takeTokens('down', c.length);
    if (w) {
      b.pause();
      setTimeout(() => b.resume(), w);
    }
  });
  a.pipe(b);
  b.pipe(a);
  const idle = () => {
    a.destroy();
    b.destroy();
  };
  a.setTimeout(600000, idle);
  b.setTimeout(600000, idle);
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
}

function handle(sock) {
  sock.on('error', () => {});
  sock.setNoDelay(true);
  const src = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
  const allow = allowed();
  if (allow.size && !allow.has(src)) {
    counters.refused += 1;
    return sock.destroy();
  }
  const mc = adv().maxConns;
  if (mc && counters.active >= mc) {
    counters.refused += 1;
    return sock.destroy();
  }
  counters.active += 1;
  counters.total += 1;
  sock.once('close', () => (counters.active -= 1));
  sock.setTimeout(15000, () => sock.destroy());

  let buf = Buffer.alloc(0);
  const onData = async (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 32 * 1024) return deny(sock, 431, 'Request Header Fields Too Large');
    const end = buf.indexOf('\r\n\r\n');
    if (end === -1) return;
    sock.removeListener('data', onData);
    sock.pause();
    const head = buf.subarray(0, end).toString('latin1');
    const rest = buf.subarray(end + 4);
    const lines = head.split('\r\n');
    const [method, target, version] = lines[0].split(' ');
    const headers = lines.slice(1);
    const auth = headers.find((h) => /^proxy-authorization:/i.test(h));
    let user = '';
    let pass = '';
    if (auth) {
      const v = auth.slice(auth.indexOf(':') + 1).trim();
      if (/^basic /i.test(v)) {
        const dec = Buffer.from(v.slice(6), 'base64').toString('utf8');
        const i = dec.indexOf(':');
        user = dec.slice(0, i);
        pass = dec.slice(i + 1);
      }
    }
    if (!config || !config.enabled || !user || !safeEqual(pass, config.pass) || !user.startsWith(config.user)) {
      return deny(sock, 407, 'Proxy Authentication Required');
    }
    const egress = egressFor(user);
    if (!egress) return deny(sock, 403, 'Egress Not Available');
    const pinned = !config.rotate && user.startsWith(`${config.user}-ip-`);
    sock.setTimeout(0);
    try {
      if (method === 'CONNECT') {
        const i = target.lastIndexOf(':');
        const host = target.slice(0, i).replace(/^\[|\]$/g, '');
        const port = Number(target.slice(i + 1)) || 443;
        // SMTP sortant interdit (anti-spam) : premier niveau, avant même le pare-feu de l'hôte.
        if (SMTP_PORTS.has(port)) {
          counters.smtp += 1;
          return deny(sock, 403, 'Forbidden');
        }
        if (blockedDest(host, port)) return deny(sock, 403, 'Forbidden');
        const up = await dialRobust(host, port, egress, pinned);
        sock.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (rest.length) up.write(rest);
        pipeCounted(sock, up);
        sock.resume();
        return;
      }
      const u = new URL(target);
      if (u.protocol !== 'http:') return deny(sock, 400, 'Bad Request');
      if (SMTP_PORTS.has(Number(u.port) || 80)) {
        counters.smtp += 1;
        return deny(sock, 403, 'Forbidden');
      }
      if (blockedDest(u.hostname.replace(/^\[|\]$/g, ''), Number(u.port) || 80)) return deny(sock, 403, 'Forbidden');
      const up = await dialRobust(u.hostname.replace(/^\[|\]$/g, ''), Number(u.port) || 80, egress, pinned);
      const kept = headers.filter((h) => !/^(proxy-authorization|proxy-connection|connection|keep-alive):/i.test(h));
      up.write(`${method} ${u.pathname}${u.search} ${version || 'HTTP/1.1'}\r\n${kept.join('\r\n')}\r\nConnection: close\r\n\r\n`);
      if (rest.length) up.write(rest);
      pipeCounted(sock, up);
      sock.resume();
    } catch (e) {
      counters.errors += 1;
      deny(sock, 502, 'Bad Gateway');
    }
  };
  sock.on('data', onData);
}

function applyProxy() {
  const port = config && config.enabled ? Number(config.port) : null;
  if (server && serverPort === port) return;
  if (server) {
    server.close();
    server = null;
    serverPort = null;
    log('info', 'Proxy arrêté.');
  }
  if (!port) return;
  const s = net.createServer({ allowHalfOpen: false }, handle);
  s.maxConnections = 200000;
  s.on('error', (e) => {
    log('error', `Proxy : écoute impossible sur le port ${port} (${e.message})`);
    server = null;
    serverPort = null;
  });
  s.listen({ port, host: '::', ipv6Only: false, backlog: 4096 }, () => log('info', `Proxy en écoute sur le port ${port}.`));
  server = s;
  serverPort = port;
}

// ───────────────────────────── stats ─────────────────────────────

let lastCpu = null;
function cpuPercent() {
  try {
    const p = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    const idle = p[3] + (p[4] || 0);
    const total = p.reduce((a, b) => a + b, 0);
    let pct = 0;
    if (lastCpu) pct = 100 * (1 - (idle - lastCpu.idle) / Math.max(1, total - lastCpu.total));
    lastCpu = { idle, total };
    return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
  } catch {
    return null;
  }
}
function memInfo() {
  try {
    const m = Object.fromEntries(
      fs.readFileSync('/proc/meminfo', 'utf8').split('\n').filter(Boolean).map((l) => {
        const [k, v] = l.split(':');
        return [k, parseInt(v, 10) * 1024];
      }),
    );
    return { total: m.MemTotal, used: m.MemTotal - (m.MemAvailable ?? m.MemFree) };
  } catch {
    return { total: os.totalmem(), used: os.totalmem() - os.freemem() };
  }
}
function diskInfo() {
  try {
    const s = fs.statfsSync(DATA);
    return { total: s.blocks * s.bsize, used: (s.blocks - s.bavail) * s.bsize };
  } catch {
    return null;
  }
}
function uptimeSec() {
  try {
    return Math.round(parseFloat(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]));
  } catch {
    return Math.round(os.uptime());
  }
}
function osName() {
  try {
    const h = fs.readFileSync('/host-os-release', 'utf8');
    return (/PRETTY_NAME="?([^"\n]+)/.exec(h) || [])[1] || null;
  } catch {
    return null;
  }
}

// ───────────────────────────── commandes ─────────────────────────────

function docker(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      { socketPath: '/var/run/docker.sock', method, path, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} },
      (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => (res.statusCode >= 400 ? reject(new Error(`docker ${res.statusCode} ${s.slice(0, 200)}`)) : resolve(s)));
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** Lance un conteneur auxiliaire (docker:cli) qui exécute un script sur l'hôte : le conteneur de l'agent peut ainsi être reconstruit. */
async function runHelper(script) {
  await docker('POST', '/images/create?fromImage=docker&tag=27-cli');
  await docker('DELETE', '/containers/uhq-node-helper?force=true').catch(() => {});
  const created = JSON.parse(
    await docker('POST', '/containers/create?name=uhq-node-helper', {
      Image: 'docker:27-cli',
      Cmd: ['sh', `/data/build/${script}`],
      Env: [`HOST_DATA=${HOST_DATA}`, 'BUILD_DIR=/data/build'],
      HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock', `${HOST_DATA}:/data`], AutoRemove: true, NetworkMode: 'host' },
    }),
  );
  await docker('POST', `/containers/${created.Id}/start`);
}

async function downloadBuild() {
  fs.mkdirSync(`${DATA}/build`, { recursive: true });
  for (const name of ['agent.js', 'Dockerfile', 'update.sh', 'uninstall.sh']) {
    const body = await call(state.base, `/api/agent/files/${name}`, null, state.secret, 30000);
    fs.writeFileSync(`${DATA}/build/${name}`, body, { mode: 0o644 });
  }
}

async function runCommand(cmd) {
  const done = (ok, message) => results.push({ id: cmd.id, ok, message: String(message || '').slice(0, 300), at: Date.now() });
  try {
    switch (cmd.action) {
      case 'restart':
        done(true, 'redémarrage');
        await flush();
        await docker('POST', `/containers/${CONTAINER}/restart?t=2`);
        return;
      case 'diagnose': {
        const lines = await diagnose();
        done(true, `${lines.length} vérifications — détail dans les journaux`);
        return;
      }
      case 'resync':
        await queueNet();
        done(true, `IPv4 : ${net4.length}, IPv6 : ${v6mode}`);
        return;
      case 'update':
        await downloadBuild();
        done(true, 'mise à jour lancée');
        await flush();
        await runHelper('update.sh');
        return;
      case 'uninstall':
        await downloadBuild();
        await teardownNetwork();
        done(true, 'désinstallation lancée');
        await flush();
        await runHelper('uninstall.sh');
        return;
      default:
        done(false, 'commande inconnue');
    }
  } catch (e) {
    log('error', `Commande ${cmd.action} : ${e.message}`);
    done(false, e.message);
  }
}

// ───────────────────────────── boucle ─────────────────────────────

async function enroll() {
  const e = readJson(ENROLL_FILE);
  if (!e || !e.base || !e.token) throw new Error(`Aucune inscription : ${ENROLL_FILE} absent. Relancez la commande d'installation depuis le panel.`);
  const scan = scanInterfaces();
  const r = await call(e.base, '/api/agent/enroll', {
    token: e.token,
    hostname: os.hostname(),
    ipv4: scan.v4,
    ipv6: scan.v6.map((a) => a.address),
    version: AGENT_VERSION,
    capabilities: capabilities(),
    name: e.name,
    port: e.port,
    replaces: e.replaces || undefined,
    mode: e.mode || undefined,
  });
  if (!r || !r.nodeId || !r.secret) throw new Error('réponse d\'inscription invalide');
  state = { base: e.base, nodeId: r.nodeId, secret: r.secret };
  writeJson(STATE_FILE, state);
  try {
    fs.unlinkSync(ENROLL_FILE);
  } catch {}
  log('info', `Inscrite auprès du panel (node ${r.nodeId}).`);
}

let flushing = null;
async function flush() {
  if (flushing) return flushing;
  flushing = (async () => {
    const newLogs = logs.filter((l) => l.at > logSentAt);
    const mem = memInfo();
    const body = {
      version: AGENT_VERSION,
      configVersion: config ? config.version : 0,
      startedAt: STARTED_AT,
      settling,
      stats: {
        cpu: cpuPercent(),
        cpus: os.cpus().length,
        load: os.loadavg(),
        mem,
        disk: diskInfo(),
        uptime: uptimeSec(),
        conns: counters.active,
        total: counters.total,
        rx: counters.rx,
        tx: counters.tx,
        refused: counters.refused,
        smtp: counters.smtp,
        errors: counters.errors,
        proxy: !!server,
      },
      net: { ipv4: net4, publicIpv4, publicIpv6, v6prefix: prefixStr(v6prefix), v6mode, v6listed: v6set.size, iface },
      capabilities: capabilities(),
      host: { hostname: os.hostname(), os: osName(), kernel: os.release(), arch: os.arch() },
      results: results.splice(0),
      logs: newLogs.slice(-50),
    };
    if (newLogs.length) logSentAt = newLogs[newLogs.length - 1].at;
    const r = await call(state.base, '/api/agent/heartbeat', body, state.secret);
    if (r && r.config && (!config || r.config.version !== config.version)) {
      const netChanged = JSON.stringify([r.config.ipv4Extra, r.config.ipv6Prefix, r.config.ipv6List, r.config.ipv6Enabled, (r.config.adv || {}).v6Mode, (r.config.adv || {}).prefixLen]) !== netKey;
      config = r.config;
      netKey = JSON.stringify([config.ipv4Extra, config.ipv6Prefix, config.ipv6List, config.ipv6Enabled, (config.adv || {}).v6Mode, (config.adv || {}).prefixLen]);
      try {
        writeJson(CONFIG_FILE, config);
      } catch {}
      if (netChanged) void queueNet();
      applyProxy();
    }
    for (const c of (r && r.commands) || []) void runCommand(c);
  })().finally(() => (flushing = null));
  return flushing;
}

async function main() {
  log('info', `UHQ Node Agent ${AGENT_VERSION} — démarrage.`);
  // Dernière configuration connue : réseau préparé une seule fois avec la bonne liste, proxy servi dès le démarrage.
  const saved = state ? readJson(CONFIG_FILE) : null;
  if (saved && saved.version) {
    config = saved;
    netKey = JSON.stringify([config.ipv4Extra, config.ipv6Prefix, config.ipv6List, config.ipv6Enabled, (config.adv || {}).v6Mode, (config.adv || {}).prefixLen]);
  }
  // Réseau préparé AVANT l'inscription : les capacités détectées (type, IPv4, préfixe IPv6, mode) partent dès la poignée de main.
  // Node déjà inscrite : réseau préparé en arrière-plan, le battement part tout de suite. Première inscription : on attend (capacités).
  if (state) {
    if (config) applyProxy();
    void queueNet();
  } else {
    await setupNetwork().catch((e) => log('error', `Réseau : ${e.message}`));
    if (config) applyProxy();
    settling = false;
  }
  while (!state) {
    try {
      await enroll();
    } catch (e) {
      log('error', `Inscription : ${e.message}`);
      if (e.status === 403 || e.status === 404) {
        log('error', "Jeton d'installation invalide ou expiré : générez une nouvelle commande d'installation dans le panel.");
        await new Promise((r) => setTimeout(r, 60000));
      } else await new Promise((r) => setTimeout(r, 10000));
    }
  }
  let fails = 0;
  let netRetryAt = Date.now() + 30 * 60_000;
  for (;;) {
    try {
      await flush();
      fails = 0;
      // IPv6 inutilisable : nouvel essai automatique toutes les 30 min (préfixe activé ou routé plus tard chez l'hébergeur).
      if (v6mode === 'failed' && Date.now() > netRetryAt) {
        netRetryAt = Date.now() + 30 * 60_000;
        log('info', 'IPv6 : nouvel essai automatique.');
        void queueNet();
      }
    } catch (e) {
      fails += 1;
      if (e.status === 401) {
        log('error', 'Secret refusé par le panel (node supprimée ou réinstallée ailleurs). Arrêt du proxy.');
        if (server) server.close();
        server = null;
        config = null;
      } else if (fails === 1 || fails % 12 === 0) log('warn', `Panel injoignable : ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, fails ? Math.min(10000, 3000 * fails) : 5000));
  }
}

process.on('uncaughtException', (e) => log('error', `Exception : ${e && e.stack ? e.stack.split('\n')[0] : e}`));
process.on('unhandledRejection', (e) => log('error', `Rejet : ${e && e.message ? e.message : e}`));
/** Arrêt propre (docker stop) : adresses posées retirées, ndppd et pare-feu SMTP nettoyés, puis sortie. */
let stopping = false;
async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log('info', `Arrêt demandé (${sig}) : nettoyage du réseau…`);
  try {
    if (server) server.close();
    await teardownNetwork();
  } catch (e) {
    log('warn', `Nettoyage : ${e.message}`);
  }
  process.exit(0);
}

/** Commandes manuelles sur la node : `docker exec uhq-node node agent.js <commande>`. */
async function cli(cmd) {
  if (cmd === 'update') {
    if (!state) throw new Error("node non inscrite : relancez la commande d'installation");
    console.log('Téléchargement de la dernière version de l\'agent…');
    await downloadBuild();
    await runHelper('update.sh');
    console.log("Mise à jour lancée : l'agent est reconstruit puis redémarré (environ 1 minute).");
    return;
  }
  if (cmd === 'status') {
    const cfg = readJson(CONFIG_FILE) || {};
    console.log(JSON.stringify({ version: AGENT_VERSION, nodeId: state && state.nodeId, panel: state && state.base, port: cfg.port, ipv6Mode: (cfg.adv || {}).v6Mode || 'auto', ipv6Listed: (cfg.ipv6List || []).length }, null, 2));
    return;
  }
  if (cmd === 'cleanup') {
    iface = defaultIface();
    await cleanLeftovers();
    console.log('Adresses IPv6 posées par l\'agent retirées.');
    return;
  }
  console.log('Commandes : update | status | cleanup');
}

if (process.argv[2]) {
  cli(process.argv[2]).then(
    () => process.exit(0),
    (e) => {
      console.error(`Erreur : ${e.message}`);
      process.exit(1);
    },
  );
} else {
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  main();
}
