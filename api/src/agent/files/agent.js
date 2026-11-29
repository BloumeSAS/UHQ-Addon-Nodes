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
const AGENT_VERSION = '1.0.0';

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

function sh(cmd, args, input) {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() }),
    );
    if (input != null) {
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

// ───────────────────────────── IPv6 ─────────────────────────────

/** Adresse IPv6 → 8 groupes de 16 bits. */
function v6groups(addr) {
  let a = addr.split('%')[0];
  if (a.includes('.')) return null;
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = a.includes('::') ? 8 - h.length - t.length : 0;
  const g = [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((x) => parseInt(x || '0', 16));
  return g.length === 8 && g.every((x) => x >= 0 && x <= 0xffff) ? g : null;
}
const v6str = (g) => g.map((x) => x.toString(16)).join(':');
/** Préfixe /64 (4 premiers groupes) d'une adresse, ex. "2a01:4f8:1:2". */
function prefix64(addr) {
  const g = v6groups(addr);
  return g ? g.slice(0, 4).map((x) => x.toString(16)).join(':') : null;
}
function randomInPrefix(p) {
  const g = p.split(':').map((x) => parseInt(x, 16));
  const r = crypto.randomBytes(8);
  for (let i = 0; i < 4; i++) g.push(r.readUInt16BE(i * 2));
  if (g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] <= 1) g[7] = 2 + (r[0] % 200);
  return v6str(g);
}
function inPrefix(addr, p) {
  return !!p && prefix64(addr) === p;
}

// ───────────────────────────── état ─────────────────────────────

let state = readJson(STATE_FILE); // { base, nodeId, secret }
let config = null; // poussée par l'addon
let net4 = []; // IPv4 publiques utilisables pour sortir
let v6prefix = null; // préfixe /64 utilisable
let v6mode = 'none'; // routed | ndp | failed | none
let v6set = new Set(); // adresses IPv6 « listées » (mode ndp : seules utilisables)
let publicIpv4 = null;
let publicIpv6 = null;
let iface = null;
const results = [];
const counters = { active: 0, total: 0, rx: 0, tx: 0, refused: 0, errors: 0 };
let server = null;
let serverPort = null;
let netKey = '';

function defaultIface() {
  try {
    const route = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1);
    for (const l of route) {
      const p = l.trim().split(/\s+/);
      if (p[1] === '00000000' && p[0]) return p[0];
    }
  } catch {}
  return Object.keys(os.networkInterfaces()).find((n) => n !== 'lo' && !n.startsWith('docker') && !n.startsWith('br-') && !n.startsWith('veth')) || 'eth0';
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
function isGlobal6(ip) {
  const g = v6groups(ip);
  if (!g) return false;
  return (g[0] & 0xe000) === 0x2000; // 2000::/3
}

function scanInterfaces() {
  const v4 = [];
  const v6 = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (name === 'lo' || name.startsWith('docker') || name.startsWith('br-') || name.startsWith('veth') || name.startsWith('uvpn')) continue;
    for (const a of list || []) {
      if (a.internal) continue;
      if (a.family === 'IPv4' && isPublic4(a.address)) v4.push(a.address);
      if (a.family === 'IPv6' && isGlobal6(a.address)) v6.push(a.address);
    }
  }
  return { v4: [...new Set(v4)], v6: [...new Set(v6)] };
}

// ───────────────────────────── réseau ─────────────────────────────

async function setupNetwork() {
  iface = defaultIface();
  const want = config || {};
  // IPv4 supplémentaires (achetées chez l'hébergeur) : ajoutées à l'interface si absentes.
  for (const ip of want.ipv4Extra || []) {
    if (!net.isIPv4(ip)) continue;
    const r = await sh('ip', ['-4', 'addr', 'add', `${ip}/32`, 'dev', iface]);
    if (!r.ok && !/exists/i.test(r.out)) log('warn', `IPv4 ${ip} : ${r.out}`);
  }
  const scan = scanInterfaces();
  net4 = scan.v4;
  if (!publicIpv4) publicIpv4 = await fetchText('http://api.ipify.org', undefined, 4).catch(() => null);
  if (publicIpv4 && !net.isIPv4(publicIpv4)) publicIpv4 = null;
  // Derrière un NAT (IP publique non portée par l'interface) : on sort quand même par l'adresse de l'interface.
  if (net4.length === 0) {
    const any = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
    if (any) net4 = [any.address];
  }

  // IPv6 : préfixe imposé par l'admin, sinon celui de la première adresse globale.
  const forced = want.ipv6Prefix ? prefix64(want.ipv6Prefix.replace(/\/\d+$/, '').replace(/::$/, '::1')) : null;
  v6prefix = forced || (scan.v6[0] ? prefix64(scan.v6[0]) : null);
  publicIpv6 = scan.v6[0] || null;
  v6set = new Set((want.ipv6List || []).filter((a) => inPrefix(a, v6prefix)));
  v6mode = 'none';
  if (!v6prefix || want.ipv6Enabled === false) return;

  writeSysctl('net.ipv6.ip_nonlocal_bind', 1);
  const r = await sh('ip', ['-6', 'route', 'replace', 'local', `${v6prefix}::/64`, 'dev', 'lo']);
  if (!r.ok) log('warn', `route locale IPv6 : ${r.out}`);

  // Test de sortie avec une adresse prise AU HASARD dans le /64 : si elle répond, tout le préfixe est routé vers ce serveur.
  const probe = randomInPrefix(v6prefix);
  const ok = await fetchText('http://api6.ipify.org', probe, 6).then((ip) => ip === probe || inPrefix(ip, v6prefix)).catch(() => false);
  if (ok) {
    v6mode = 'routed';
    log('info', `IPv6 : préfixe ${v6prefix}::/64 routé — toutes les adresses sont utilisables.`);
    return;
  }
  // Préfixe « sur le lien » : l'hébergeur demande qui porte chaque adresse (NDP) → on répond pour les adresses listées.
  writeSysctl(`net.ipv6.conf.all.proxy_ndp`, 1);
  writeSysctl(`net.ipv6.conf.${iface}.proxy_ndp`, 1);
  const list = [...v6set];
  if (list.length) {
    const batch = list.map((a) => `-6 neigh replace proxy ${a} dev ${iface}`).join('\n') + '\n';
    const b = await sh('ip', ['-force', '-batch', '-'], batch);
    if (!b.ok) log('warn', `NDP proxy : ${b.out.slice(0, 300)}`);
    const test = list[Math.floor(Math.random() * list.length)];
    const ok2 = await fetchText('http://api6.ipify.org', test, 6).then((ip) => ip === test).catch(() => false);
    if (ok2) {
      v6mode = 'ndp';
      log('info', `IPv6 : mode NDP — ${list.length} adresses listées utilisables.`);
      return;
    }
  }
  v6mode = 'failed';
  log('warn', `IPv6 : aucune sortie possible avec les adresses du préfixe ${v6prefix}::/64 (vérifiez qu'il est bien attribué à ce serveur).`);
}

async function teardownNetwork() {
  if (v6prefix) await sh('ip', ['-6', 'route', 'del', 'local', `${v6prefix}::/64`, 'dev', 'lo']);
  for (const a of v6set) await sh('ip', ['-6', 'neigh', 'del', 'proxy', a, 'dev', iface || defaultIface()]);
  for (const ip of (config && config.ipv4Extra) || []) await sh('ip', ['-4', 'addr', 'del', `${ip}/32`, 'dev', iface || defaultIface()]);
}

// ───────────────────────────── proxy ─────────────────────────────

const allowed = () => new Set((config && config.allowIps) || []);

/** Choisit l'adresse de sortie d'après l'identifiant : base, base-v4, base-v6, base-ip-<ip> (IPv6 : ":" remplacés par "_"). */
function egressFor(username) {
  const base = config.user;
  if (username === base || username === `${base}-v4`) {
    if (!net4.length) return null;
    return { ip: net4[Math.floor(Math.random() * net4.length)], family: 4 };
  }
  if (username === `${base}-v6`) {
    if (v6mode === 'routed') return { ip: randomInPrefix(v6prefix), family: 6 };
    if (v6mode === 'ndp' && v6set.size) {
      const l = [...v6set];
      return { ip: l[Math.floor(Math.random() * l.length)], family: 6 };
    }
    return null;
  }
  const pre = `${base}-ip-`;
  if (!username.startsWith(pre)) return null;
  const ip = username.slice(pre.length).replace(/_/g, ':');
  if (net.isIPv4(ip)) return net4.includes(ip) ? { ip, family: 4 } : null;
  if (net.isIPv6(ip)) {
    if (v6mode === 'routed' && inPrefix(ip, v6prefix)) return { ip, family: 6 };
    if (v6mode === 'ndp' && v6set.has(ip)) return { ip, family: 6 };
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
      dns.lookup(host, { family }, (err, address) => {
        if (err) {
          if (family === 6 && config.v6FallbackV4 !== false && net4.length) return tryFamily(4, net4[0]);
          return reject(err);
        }
        // Jamais vers le serveur lui-même ni son réseau privé (loopback, RFC 1918, ULA, lien local, CGNAT, multicast).
        if (net.isIPv4(address) ? !isPublic4(address) : !isGlobal6(address)) return reject(new Error('destination interdite'));
        const up = net.connect({ host: address, port, localAddress, family });
        up.setNoDelay(true);
        const t = setTimeout(() => up.destroy(new Error('timeout')), 15000);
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

function pipeCounted(a, b) {
  a.on('data', (c) => (counters.tx += c.length));
  b.on('data', (c) => (counters.rx += c.length));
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
  const src = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
  const allow = allowed();
  if (allow.size && !allow.has(src)) {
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
    sock.setTimeout(0);
    try {
      if (method === 'CONNECT') {
        const i = target.lastIndexOf(':');
        const host = target.slice(0, i).replace(/^\[|\]$/g, '');
        const port = Number(target.slice(i + 1)) || 443;
        const up = await dial(host, port, egress);
        sock.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (rest.length) up.write(rest);
        pipeCounted(sock, up);
        sock.resume();
        return;
      }
      const u = new URL(target);
      if (u.protocol !== 'http:') return deny(sock, 400, 'Bad Request');
      const up = await dial(u.hostname.replace(/^\[|\]$/g, ''), Number(u.port) || 80, egress);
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
      case 'resync':
        await setupNetwork();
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
    ipv6: scan.v6,
    version: AGENT_VERSION,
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
        errors: counters.errors,
        proxy: !!server,
      },
      net: { ipv4: net4, publicIpv4, publicIpv6, v6prefix, v6mode, v6listed: v6set.size, iface },
      host: { hostname: os.hostname(), os: osName(), kernel: os.release(), arch: os.arch() },
      results: results.splice(0),
      logs: newLogs.slice(-50),
    };
    if (newLogs.length) logSentAt = newLogs[newLogs.length - 1].at;
    const r = await call(state.base, '/api/agent/heartbeat', body, state.secret);
    if (r && r.config && (!config || r.config.version !== config.version)) {
      const netChanged = JSON.stringify([r.config.ipv4Extra, r.config.ipv6Prefix, r.config.ipv6List, r.config.ipv6Enabled]) !== netKey;
      config = r.config;
      netKey = JSON.stringify([config.ipv4Extra, config.ipv6Prefix, config.ipv6List, config.ipv6Enabled]);
      if (netChanged) await setupNetwork();
      applyProxy();
    }
    for (const c of (r && r.commands) || []) void runCommand(c);
  })().finally(() => (flushing = null));
  return flushing;
}

async function main() {
  log('info', `UHQ Node Agent ${AGENT_VERSION} — démarrage.`);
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
  await setupNetwork().catch((e) => log('error', `Réseau : ${e.message}`));
  let fails = 0;
  for (;;) {
    try {
      await flush();
      fails = 0;
    } catch (e) {
      fails += 1;
      if (e.status === 401) {
        log('error', 'Secret refusé par le panel (node supprimée ou réinstallée ailleurs). Arrêt du proxy.');
        if (server) server.close();
        server = null;
        config = null;
      } else if (fails === 1 || fails % 12 === 0) log('warn', `Panel injoignable : ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, fails ? Math.min(30000, 5000 * fails) : 5000));
  }
}

process.on('uncaughtException', (e) => log('error', `Exception : ${e && e.stack ? e.stack.split('\n')[0] : e}`));
process.on('unhandledRejection', (e) => log('error', `Rejet : ${e && e.message ? e.message : e}`));
main();
