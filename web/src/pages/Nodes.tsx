import { MouseEvent, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useAddon } from '../context';
import { useT } from '../i18n';
import { useApi, useFetch } from '../lib/api';
import { fmtDateTime, timeAgo } from '../lib/format';
import { Icon, IconName } from '../components/icons';
import { useRef } from 'react';
import { Badge, Card, CopyButton, Empty, ErrorBox, Field, Modal, Notice, PageSkeleton, SearchInput, Stat, Switch as RawSwitch, Tabs, useConfirm } from '../components/ui';

/** Interrupteur avec son libellé visible. */
function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <div className="row-between gap-2"><span className="text-sm">{label}</span><RawSwitch checked={checked} onChange={onChange} label={label} /></div>
  );
}

/** Options de suppression : état propre (la fenêtre de confirmation est figée à son ouverture), valeurs lues via la référence. */
function DeleteOptions({ opts, enrolled, category }: { opts: { current: { uninstall: boolean; category: boolean } }; enrolled: boolean; category: boolean }) {
  const t = useT();
  const [u, setU] = useState(opts.current.uninstall);
  const [c, setC] = useState(opts.current.category);
  return (
    <div className="stack-sm">
      <p>{t('c.deleteText')}</p>
      {enrolled && <Switch checked={u} onChange={(v) => { setU(v); opts.current.uninstall = v; }} label={t('c.uninstall')} />}
      {category && <Switch checked={c} onChange={(v) => { setC(v); opts.current.category = v; }} label={t('c.deleteCategory')} />}
    </div>
  );
}

export interface NodeView {
  id: string; name: string; createdAt: string; status: 'online' | 'offline' | 'pending'; enrolled: boolean; installPending: boolean; installExpiresAt: number | null;
  host: string; effectiveHost: string | null; port: number; user: string; pass: string; enabled: boolean;
  ipv4Extra: string[]; ipv6Enabled: boolean; ipv6Prefix: string; ipv6Count: number; rotationLines: boolean; ipv4Lines: boolean; adv?: Adv; updating: boolean; configuring: boolean; sharedName: string | null;
  category: string | null; color: string; lastSeen: number | null; version: string | null; latestVersion: string; updateAvailable: boolean;
  stats: { cpu: number | null; cpus: number; load: number[]; mem: { total: number; used: number } | null; disk: { total: number; used: number } | null; uptime: number; conns: number; total: number; rx: number; tx: number; refused: number; errors: number; smtp?: number; proxy: boolean } | null;
  net: { ipv4: string[]; publicIpv4: string | null; publicIpv6: string | null; v6prefix: string | null; v6mode: 'routed' | 'ndp' | 'failed' | 'none'; v6listed: number; iface: string | null } | null;
  hostInfo: { hostname?: string; os?: string | null; kernel?: string; arch?: string } | null;
  country: string | null; ipCount: { v4: number; v6: number };
  caps: { node_type: 'dual-stack' | 'ipv4-only' | 'ipv6-only' | 'none'; ipv4_addresses: string[]; ipv6_prefix: string | null; ipv6_mode: string; ipv6_gateway: string | null; ipv6_repaired: boolean; ipv6_reason?: string; smtp_blocked: boolean; smtp_firewall: boolean } | null;
  sync: { at: number; ok: boolean; total: number; message: string } | null;
  results: { id: string; action: string; ok: boolean; message: string; at: number }[];
  pendingCommands: string[];
  history?: { t: number; cpu: number | null; mem: number | null; conns: number; total?: number; rx: number; tx: number }[];
  logs?: { at: number; level: string; msg: string }[];
  lines?: { egress: string; username: string; rotate: boolean }[];
}
interface InstallView { id: string; hostname: string; name: string; step: string; status: 'running' | 'failed'; message: string; startedAt: number; updatedAt: number }
interface ListResp { nodes: NodeView[]; installs?: InstallView[]; agentVersion: string; configured: boolean; join: { command: string; expiresAt: number } | null }

const fmtBytes = (b: number) => {
  if (!b) return '0 o';
  const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1000)));
  return `${(b / 1000 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtDur = (s: number) => {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
};
const pct = (u?: { used: number; total: number } | null) => (u && u.total ? Math.round((u.used / u.total) * 100) : null);
const flag = (cc: string | null) => (cc && /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0))) : '');

function Bar({ label, value, sub }: { label: string; value: number | null; sub?: string }) {
  const v = value ?? 0;
  return (
    <div className="stack-sm" style={{ gap: '0.2rem' }}>
      <div className="row-between text-xs"><span className="text-muted">{label}</span><span>{value == null ? '—' : `${v}%`}{sub ? <span className="text-muted"> · {sub}</span> : null}</span></div>
      <div className={`progress ${v >= 90 ? 'bad' : v >= 75 ? 'warn' : ''}`}><div style={{ width: `${Math.min(100, v)}%` }} /></div>
    </div>
  );
}

/** Mini graphique (SVG) d'une série de valeurs. */
/**
 * Graphique d'une série (un point par minute) : au survol, ligne verticale + valeur et heure du point le plus proche.
 * `max` fixe l'échelle (100 pour un pourcentage), sinon elle suit la plus grande valeur.
 */
function Chart({ title, points, fmt, max: fixedMax, height = 110 }: { title: string; points: { t: number; v: number }[]; fmt: (v: number) => string; max?: number; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const last = points[points.length - 1];
  const w = 600;
  const max = fixedMax ?? Math.max(1e-9, ...points.map((p) => p.v)) * 1.1;
  const x = (i: number) => (points.length < 2 ? w / 2 : (i / (points.length - 1)) * w);
  const y = (v: number) => height - (Math.min(v, max) / max) * (height - 6) - 3;
  const pts = points.map((p, i) => `${x(i)},${y(p.v)}`).join(' ');
  const hp = hover !== null ? points[hover] : null;
  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left) / r.width) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, i)));
  };
  return (
    <section className="card chart-card">
      <header className="row-between">
        <h3 className="card-title">{title}</h3>
        <span className="chart-now">{last ? fmt(last.v) : '—'}</span>
      </header>
      {points.length < 2 ? (
        <div className="text-xs text-muted">—</div>
      ) : (
        <div className="chart-area" style={{ height }} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          <svg viewBox={`0 0 ${w} ${height}`} width="100%" height={height} preserveAspectRatio="none" role="img" aria-label={title}>
            <line x1="0" x2={w} y1={y(max)} y2={y(max)} className="chart-grid" vectorEffect="non-scaling-stroke" />
            <line x1="0" x2={w} y1={y(max / 2)} y2={y(max / 2)} className="chart-grid" vectorEffect="non-scaling-stroke" />
            <polyline points={`0,${height} ${pts} ${w},${height}`} fill="var(--primary)" opacity="0.12" stroke="none" />
            <polyline points={pts} fill="none" stroke="var(--primary)" strokeWidth="1.8" vectorEffect="non-scaling-stroke" />
            {hp && <line x1={x(hover!)} x2={x(hover!)} y1="0" y2={height} className="chart-cursor" vectorEffect="non-scaling-stroke" />}
          </svg>
          <span className="chart-max">{fmt(max)}</span>
          {hp && (
            <>
              <span className="chart-dot" style={{ left: `${(x(hover!) / w) * 100}%`, top: y(hp.v) }} />
              <div className="chart-tip" style={{ left: `${Math.min(80, Math.max(8, (x(hover!) / w) * 100))}%` }}>
                <b>{fmt(hp.v)}</b>
                <span>{new Date(hp.t).toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}


type Adv = { v6Mode: 'auto' | 'routed' | 'ndppd' | 'assigned'; prefixLen: number; refresh: boolean; warmupSec: number; refreshBatch: number; maxConns: number; maxMbps: number; blockedHosts: string[]; blockedPorts: number[] };
type AdvForm = Omit<Adv, 'blockedHosts' | 'blockedPorts' | 'warmupSec' | 'refreshBatch' | 'maxConns' | 'maxMbps'> & { warmupSec: string; refreshBatch: string; maxConns: string; maxMbps: string; blockedHosts: string; blockedPorts: string };
const ADV0: Adv = { v6Mode: 'auto', prefixLen: 0, refresh: true, warmupSec: 8, refreshBatch: 2000, maxConns: 0, maxMbps: 0, blockedHosts: [], blockedPorts: [] };
const toAdvForm = (x?: Partial<Adv> | null): AdvForm => {
  const a = { ...ADV0, ...(x ?? {}) };
  return { ...a, warmupSec: String(a.warmupSec), refreshBatch: String(a.refreshBatch), maxConns: String(a.maxConns), maxMbps: String(a.maxMbps), blockedHosts: a.blockedHosts.join('\n'), blockedPorts: a.blockedPorts.join(', ') };
};
const fromAdvForm = (f: AdvForm) => ({ ...f, warmupSec: Number(f.warmupSec), refreshBatch: Number(f.refreshBatch), maxConns: Number(f.maxConns || 0), maxMbps: Number(f.maxMbps || 0) });

/** Réglages avancés (une node, ou valeurs par défaut des nouvelles nodes). */
function AdvancedFields({ v, set }: { v: AdvForm; set: (v: AdvForm) => void }) {
  const t = useT();
  return (
    <div className="stack">
      <div className="form-grid">
        <Field label={t('adv.v6Mode')} hint={t('adv.v6ModeHint')}>
          <select className="input" value={v.v6Mode} onChange={(e) => set({ ...v, v6Mode: e.target.value as Adv['v6Mode'] })}>
            {(['auto', 'routed', 'ndppd', 'assigned'] as const).map((m) => <option key={m} value={m}>{t(`adv.m.${m}`)}</option>)}
          </select>
        </Field>
        <Field label={t('adv.prefixLen')} hint={t('adv.prefixLenHint')}>
          <select className="input" value={String(v.prefixLen)} onChange={(e) => set({ ...v, prefixLen: Number(e.target.value) })}>
            <option value="0">{t('adv.auto64')}</option><option value="64">/64</option><option value="56">/56</option><option value="48">/48</option>
          </select>
        </Field>
        <Field label={t('adv.maxConns')} hint={t('adv.zeroUnlimited')}><input className="input" type="number" min={0} value={v.maxConns} onChange={(e) => set({ ...v, maxConns: e.target.value })} /></Field>
        <Field label={t('adv.maxMbps')} hint={t('adv.maxMbpsHint')}><input className="input" type="number" min={0} value={v.maxMbps} onChange={(e) => set({ ...v, maxMbps: e.target.value })} /></Field>
      </div>
      <Switch checked={v.refresh} onChange={(x) => set({ ...v, refresh: x })} label={`${t('adv.refresh')} — ${t('adv.refreshHint')}`} />
      {v.refresh && (
        <div className="form-grid">
          <Field label={t('adv.warmup')} hint={t('adv.warmupHint')}><input className="input" type="number" min={0} max={120} value={v.warmupSec} onChange={(e) => set({ ...v, warmupSec: e.target.value })} /></Field>
          <Field label={t('adv.batch')} hint={t('adv.batchHint')}><input className="input" type="number" min={1} max={10000} value={v.refreshBatch} onChange={(e) => set({ ...v, refreshBatch: e.target.value })} /></Field>
        </div>
      )}
      <div className="form-grid">
        <Field label={t('adv.blockedHosts')} hint={t('adv.blockedHostsHint')}><textarea className="input mono" rows={3} value={v.blockedHosts} placeholder="example.com" onChange={(e) => set({ ...v, blockedHosts: e.target.value })} /></Field>
        <Field label={t('adv.blockedPorts')} hint={t('adv.blockedPortsHint')}><textarea className="input mono" rows={3} value={v.blockedPorts} placeholder="22, 3389" onChange={(e) => set({ ...v, blockedPorts: e.target.value })} /></Field>
      </div>
    </div>
  );
}

/** Réglages appliqués à chaque nouvelle node. */
function DefaultsModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const api = useApi();
  const q = useFetch<{ defaults?: Adv }>('settings');
  const [v, setV] = useState<AdvForm | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (q.data && !v) setV(toAdvForm(q.data.defaults));
  }, [q.data, v]);
  const save = async () => {
    if (!v) return;
    setBusy(true);
    try {
      await api.put('settings', { defaults: fromAdvForm(v) });
      toast.success(t('saved'));
      onClose();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('adv.defaults')} onClose={onClose} busy={busy} size="lg"
      footer={<><button className="btn btn-outline" onClick={onClose}>{t('adv.cancel')}</button><button className="btn btn-primary" onClick={save} disabled={busy || !v}>{t('save')}</button></>}>
      <div className="stack">
        <p className="text-sm text-muted">{t('adv.defaultsHint')}</p>
        {v ? <AdvancedFields v={v} set={setV} /> : <PageSkeleton rows={3} />}
      </div>
    </Modal>
  );
}

const STATUS_TONE = { online: 'good', offline: 'bad', pending: 'warn' } as const;

export default function Nodes() {
  const { token, role } = useAddon();
  const t = useT();
  const q = useFetch<ListResp>(token && role === 'ADMIN' ? 'nodes' : null);
  const [install, setInstall] = useState<{ nodeId: string; command: string; expiresAt: number; port: number; reinstall?: boolean } | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [defaults, setDefaults] = useState(false);

  useEffect(() => {
    const id = setInterval(q.reload, 5000);
    return () => clearInterval(id);
  }, [q.reload]);

  if (!token) return <div className="page"><Empty icon="key" title={t('noToken')} text={t('noTokenText')} /></div>;
  if (role !== 'ADMIN') return <div className="page"><Empty icon="ban" title={t('noAdmin')} text={t('noAdminText')} /></div>;
  if (q.loading && !q.data) return <div className="page"><PageSkeleton /></div>;
  if (q.error && !q.data) return <div className="page"><ErrorBox message={q.error} onRetry={q.reload} /></div>;
  const { nodes, configured, join } = q.data!;
  const installs = q.data!.installs ?? [];
  const online = nodes.filter((n) => n.status === 'online');
  const ips = online.reduce((s, n) => s + n.ipCount.v4 + n.ipCount.v6, 0);

  return (
    <div className="page stack">
      <div className="page-head">
        <div><h1 className="page-title">{t('title')}</h1><p className="page-sub">{t('sub')}</p></div>
        <button className="btn btn-outline" onClick={() => setDefaults(true)}><Icon name="settings" size={13} />{t('adv.defaults')}</button>
      </div>
      {defaults && <DefaultsModal onClose={() => setDefaults(false)} />}
      {!configured ? <Notice tone="warn" icon="settings">{t('notConfigured')}</Notice> : join && <JoinCard join={join} onRenewed={q.reload} />}
      {nodes.length > 0 && (
        <div className="stat-grid">
          <Stat label={t('stNodes')} value={`${online.length} / ${nodes.length}`} tone={online.length === nodes.length ? 'good' : 'warn'} />
          <Stat label={t('stIps')} value={ips.toLocaleString()} tone="primary" />
          <Stat label={t('stConns')} value={online.reduce((s, n) => s + (n.stats?.conns ?? 0), 0).toLocaleString()} />
          <Stat label={t('stTraffic')} value={fmtBytes(online.reduce((s, n) => s + (n.stats ? n.stats.rx + n.stats.tx : 0), 0))} />
        </div>
      )}
      {installs.length > 0 && <Installs list={installs} />}
      {nodes.length === 0 && installs.length === 0 ? (
        <Card><Empty icon="server" title={t('emptyTitle')} text={t('emptyText')} /></Card>
      ) : (
        <div className="node-grid">
          {nodes.map((n) => (
            <NodeCard key={n.id} n={n} onChanged={q.reload} onDetail={() => setDetail(n.id)} onInstall={(r) => setInstall({ nodeId: n.id, ...r, port: n.port, reinstall: n.enrolled })} />
          ))}
        </div>
      )}
      {install && <InstallDialog info={install} node={nodes.find((n) => n.id === install.nodeId)} onClose={() => setInstall(null)} />}
      {detail && <DetailDrawer id={detail} onClose={() => setDetail(null)} onChanged={q.reload} />}
    </div>
  );
}

function useNodeActions(n: NodeView, onChanged: () => void) {
  const t = useT();
  const api = useApi();
  const [confirm, confirmEl] = useConfirm();
  const [busy, setBusy] = useState(false);
  const ask: Record<string, [string, string]> = {
    restart: ['c.restart', 'c.restartText'], update: ['c.update', 'c.updateText'], stop: ['c.stop', 'c.stopText'],
    'rotate-credentials': ['c.rotate', 'c.rotateText'], 'regenerate-ipv6': ['c.regen', 'c.regenText'],
  };
  const run = async (action: string) => {
    const c = ask[action];
    if (c && !(await confirm({ title: t(c[0]), message: t(c[1]), tone: action === 'stop' ? 'danger' : 'primary' }))) return;
    setBusy(true);
    try {
      const r = await api.post<{ queued: boolean; message: string }>(`nodes/${n.id}/action`, { action });
      toast.success(r.queued ? `${t(`a.${action}`)} — ${r.message}` : r.message);
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, setBusy, confirm, confirmEl, api };
}

function NodeCard({ n, onChanged, onDetail, onInstall }: { n: NodeView; onChanged: () => void; onDetail: () => void; onInstall: (r: { command: string; expiresAt: number }) => void }) {
  const t = useT();
  const { lang } = useAddon();
  const { run, busy, setBusy, confirm, confirmEl, api } = useNodeActions(n, onChanged);
  const delOpts = useRef({ uninstall: true, category: false });
  const s = n.stats;
  const on = n.status === 'online';

  const createCategory = async () => {
    setBusy(true);
    try {
      const r = await api.post<NodeView>(`nodes/${n.id}/category`);
      toast.success(t('categoryCreated', { name: r.category }));
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const useShared = async () => {
    setBusy(true);
    try {
      const r = await api.post<NodeView>(`nodes/${n.id}/shared-category`);
      toast.success(t('sharedUsed', { name: r.category }));
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const getInstall = async () => {
    try {
      onInstall(await api.post<{ command: string; expiresAt: number }>(`nodes/${n.id}/install`));
    } catch (e: any) {
      toast.error(e.message);
    }
  };
  const remove = async () => {
    const ok = await confirm({
      title: t('c.delete', { name: n.name }),
      message: <DeleteOptions opts={delOpts} enrolled={n.enrolled} category={!!n.category} />,
    });
    if (!ok) return;
    try {
      await api.del(`nodes/${n.id}?uninstall=${delOpts.current.uninstall ? 1 : 0}&deleteCategory=${delOpts.current.category ? 1 : 0}`);
      toast.success(t('done'));
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    }
  };

  const action = (icon: IconName, label: string, fn: () => void, disabled = false, danger = false) => (
    <button className={`btn btn-sm ${danger ? 'btn-danger' : 'btn-outline'}`} onClick={fn} disabled={busy || disabled} title={label}><Icon name={icon} size={13} /><span>{label}</span></button>
  );

  return (
    <section className="card node-card" style={{ borderTop: `3px solid ${n.color}` }}>
      <header className="row-between">
        <div className="stack-sm" style={{ gap: '0.15rem', minWidth: 0 }}>
          <h3 className="card-title truncate">{flag(n.country)} {n.name}</h3>
          <span className="mono text-muted truncate">{n.effectiveHost ? `${n.effectiveHost}:${n.port}` : '—'}</span>
        </div>
        <div className="row gap-1" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <Badge tone={STATUS_TONE[n.status]}>{t(`status.${n.status}`)}</Badge>
          {on && !n.enabled && <Badge tone="warn">{t('proxyOff')}</Badge>}
          {n.updating ? (
            <Badge tone="warn"><span className="spinner spinner-sm" /> {t('updating')}</Badge>
          ) : n.configuring ? (
            <Badge tone="info"><span className="spinner spinner-sm" /> {t('configuring')}</Badge>
          ) : (
            n.updateAvailable && <Badge tone="info" icon="upload">{t('updateAvail', { v: n.latestVersion })}</Badge>
          )}
          {n.caps && n.caps.node_type !== 'none' && <Badge tone="primary">{t(`type.${n.caps.node_type}`)}</Badge>}
        </div>
      </header>

      {n.status !== 'pending' && n.caps?.ipv6_mode === 'failed' && n.ipv6Enabled && <Notice tone="warn">{t(n.caps.ipv6_reason === 'filtered' ? 'v6filteredHint' : n.caps.ipv6_reason === 'no_ipv6' ? 'v6noneHint' : 'v6failedHint', { p: n.caps.ipv6_prefix ?? '' })}</Notice>}
      {n.status === 'pending' ? (
        <div className="stack-sm">
          <p className="text-sm text-muted">{n.installPending ? t('installWaiting') : t('installExpires', { time: '—' })}</p>
          <button className="btn btn-primary btn-sm" onClick={getInstall}><Icon name="terminal" size={13} />{t('a.reinstall')}</button>
        </div>
      ) : (
        <>
          <div className="stack-sm">
            <Bar label={t('cpu')} value={s?.cpu ?? null} sub={s?.cpus ? `${s.cpus} cœurs`.replace('cœurs', lang === 'fr' ? 'cœurs' : 'cores') : undefined} />
            <Bar label={t('ram')} value={pct(s?.mem)} sub={s?.mem ? fmtBytes(s.mem.total) : undefined} />
            <Bar label={t('disk')} value={pct(s?.disk)} sub={s?.disk ? fmtBytes(s.disk.total) : undefined} />
          </div>
          <dl className="kv">
            {n.caps?.ipv6_prefix && <><dt>{t('prefix')}</dt><dd className="mono">{n.caps.ipv6_prefix} {n.caps.ipv6_repaired && <Badge tone="info">{t('v6repaired')}</Badge>}</dd></>}
            <dt>{t('smtp')}</dt><dd>{n.caps?.smtp_blocked ? <Badge tone="good" icon="shield">{t(n.caps.smtp_firewall ? 'smtpBoth' : 'smtpApp')}</Badge> : '—'}</dd>
            <dt>{t('ipv4')} / {t('ipv6')}</dt><dd>{n.ipCount.v4} / {n.ipCount.v6.toLocaleString()} <span className="text-muted text-xs">· {t(`v6.${n.net?.v6mode ?? 'none'}`)}</span></dd>
            <dt>{t('conns')}</dt><dd>{s?.conns ?? 0} <span className="text-muted text-xs">({(s?.total ?? 0).toLocaleString()})</span></dd>
            <dt>{t('traffic')}</dt><dd>↓ {fmtBytes(s?.rx ?? 0)} · ↑ {fmtBytes(s?.tx ?? 0)}</dd>
            <dt>{t('uptime')}</dt><dd>{s ? fmtDur(s.uptime) : '—'}</dd>
            <dt>{t('lastSeen')}</dt><dd>{n.lastSeen ? timeAgo(new Date(n.lastSeen).toISOString(), lang) : '—'}</dd>
            <dt>{t('version')}</dt><dd>{n.version ?? '—'} {!n.updateAvailable && n.version && <span className="text-muted text-xs">({t('upToDate')})</span>}</dd>
          </dl>
        </>
      )}

      <div className="section-box stack-sm" style={{ padding: '0.6rem' }}>
        <div className="row-between text-sm"><span className="text-muted">{t('category')}</span>{n.category ? <Badge tone="primary" icon="layers">{n.category}</Badge> : null}</div>
        {n.category ? (
          <>
            {n.sync && <span className={`text-xs ${n.sync.ok ? 'text-muted' : 'error-text'}`}>{t(n.sync.ok ? 'syncOk' : 'syncErr', { msg: n.sync.message })}</span>}
            {n.sharedName && n.category !== n.sharedName && (
              <button className="btn btn-outline btn-sm" onClick={useShared} disabled={busy}><Icon name="layers" size={13} />{t('useShared', { name: n.sharedName })}</button>
            )}
          </>
        ) : (
          <>
            <span className="text-xs text-muted">{t('noCategory')}</span>
            <div className="row gap-1" style={{ flexWrap: 'wrap' }}>
              <button className="btn btn-primary btn-sm" onClick={createCategory} disabled={busy}><Icon name="layers" size={13} />{t('createCategory')}</button>
              {n.sharedName && <button className="btn btn-outline btn-sm" onClick={useShared} disabled={busy}><Icon name="layers" size={13} />{t('useShared', { name: n.sharedName })}</button>}
            </div>
          </>
        )}
      </div>

      <div className="row gap-1" style={{ flexWrap: 'wrap' }}>
        {action('eye', t('a.details'), onDetail)}
        {n.enrolled && action('refresh', t('a.restart'), () => run('restart'), !on)}
        {n.enrolled && (n.enabled ? action('square', t('a.stop'), () => run('stop')) : action('play', t('a.start'), () => run('start')))}
        {n.enrolled && n.updateAvailable && action('upload', t('a.update'), () => run('update'), !on)}
        {action('trash', t('a.delete'), remove, false, true)}
      </div>
      {n.pendingCommands.length > 0 && <span className="text-xs text-muted">{t('queued')} : {n.pendingCommands.map((c) => t(`a.${c}`)).join(', ')}</span>}
      {confirmEl}
    </section>
  );
}

const STEPS = ['checks', 'config', 'docker', 'build', 'starting'];
/** Installations lancées sur des serveurs : étape en cours, échec avec sa raison ; disparaissent à l'inscription ou à l'annulation. */
function Installs({ list }: { list: InstallView[] }) {
  const t = useT();
  const { lang } = useAddon();
  return (
    <div className="node-grid">
      {list.map((i) => {
        const idx = Math.max(0, STEPS.indexOf(i.step));
        return (
          <section key={i.id} className="card node-card install-card">
            <header className="row-between">
              <div className="stack-sm" style={{ gap: '0.15rem', minWidth: 0 }}>
                <h3 className="card-title truncate">{i.name || i.hostname || t('instUnknown')}</h3>
                <span className="mono text-muted truncate">{i.hostname}</span>
              </div>
              {i.status === 'failed' ? <Badge tone="bad">{t('instFailed')}</Badge> : <Badge tone="warn"><span className="spinner spinner-sm" /> {t('instRunning')}</Badge>}
            </header>
            <ol className="install-steps">
              {STEPS.map((s, k) => (
                <li key={s} className={k < idx ? 'done' : k === idx ? (i.status === 'failed' ? 'bad' : 'now') : ''}>
                  <span className="dot">{k < idx ? '✓' : k === idx && i.status === 'failed' ? '✗' : k + 1}</span>{t(`step.${s}`)}
                </li>
              ))}
            </ol>
            {i.status === 'failed' && i.message && <Notice tone="error">{i.message}</Notice>}
            <span className="text-xs text-muted">{t('instSince', { ago: timeAgo(new Date(i.startedAt).toISOString(), lang) })}</span>
          </section>
        );
      })}
    </div>
  );
}

/** Ajout d'une node : la commande est affichée directement ; le script fait le reste sur le serveur (vérifications, questions, installation). */

/** Options du script d'installation, ajoutées à la commande par des interrupteurs. */
function InstallOptions({ command }: { command: string }) {
  const t = useT();
  const [o, setO] = useState({ yes: true, mode: '' as '' | 'ipv4-only' | 'ipv6-only', name: '', port: '' });
  const flags = [
    o.yes && '--yes',
    o.mode && `--${o.mode}`,
    o.name.trim() && `--name "${o.name.trim().replace(/["\\$`]/g, '')}"`,
    /^\d{4,5}$/.test(o.port) && `--port ${o.port}`,
  ].filter(Boolean);
  const full = flags.length ? command.replace(/\| ?sudo bash\s*$/, `| sudo bash -s -- ${flags.join(' ')}`) : command;
  return (
    <div className="stack-sm">
      <div className="cred"><code>{full}</code><CopyButton text={full} /></div>
      <Switch checked={o.yes} onChange={(v) => setO({ ...o, yes: v })} label={`--yes — ${t('opt.yes')}`} />
      <Switch checked={o.mode === 'ipv4-only'} onChange={(v) => setO({ ...o, mode: v ? 'ipv4-only' : '' })} label={`--ipv4-only — ${t('opt.v4')}`} />
      <Switch checked={o.mode === 'ipv6-only'} onChange={(v) => setO({ ...o, mode: v ? 'ipv6-only' : '' })} label={`--ipv6-only — ${t('opt.v6')}`} />
      <div className="form-grid">
        <Field label={`--name — ${t('opt.name')}`}><input className="input" value={o.name} maxLength={50} placeholder={t('opt.namePh')} onChange={(e) => setO({ ...o, name: e.target.value })} /></Field>
        <Field label={`--port — ${t('opt.port')}`}><input className="input" type="number" min={1024} max={65535} value={o.port} placeholder="28900" onChange={(e) => setO({ ...o, port: e.target.value })} /></Field>
      </div>
    </div>
  );
}

/** Commandes à lancer en SSH sur la node (mise à jour manuelle, arrêt, journaux…). */
function NodeCommands() {
  const t = useT();
  const cmds: [string, string][] = [
    ['update', 'docker exec uhq-node node agent.js update'],
    ['status', 'docker exec uhq-node node agent.js status'],
    ['logs', 'docker logs -f --tail 100 uhq-node'],
    ['restart', 'docker restart -t 300 uhq-node'],
    ['stop', 'docker stop -t 300 uhq-node'],
    ['start', 'docker start uhq-node'],
    ['cleanup', 'docker exec uhq-node node agent.js cleanup'],
    ['uninstall', 'docker stop -t 300 uhq-node; docker rm uhq-node; docker rmi uhq-node-agent:latest; rm -rf /opt/uhq-node'],
  ];
  return (
    <div className="stack-sm">
      <p className="text-sm text-muted">{t('cmd.hint')}</p>
      {cmds.map(([id, c]) => (
        <Field key={id} label={t(`cmd.${id}`)}><div className="cred"><code>{c}</code><CopyButton text={c} /></div></Field>
      ))}
    </div>
  );
}

function JoinCard({ join, onRenewed }: { join: { command: string; expiresAt: number }; onRenewed: () => void }) {
  const t = useT();
  const { lang } = useAddon();
  const api = useApi();
  const renew = async () => {
    try {
      await api.post('nodes/join/renew');
      onRenewed();
    } catch (e: any) {
      toast.error(e.message);
    }
  };
  return (
    <Card title={<span className="row gap-2"><Icon name="plus" size={15} />{t('add')}</span>} right={<button className="btn btn-ghost btn-sm" onClick={renew} title={t('joinRenew')}><Icon name="refresh" size={13} />{t('joinRenew')}</button>}>
      <div className="stack-sm">
        <p className="text-sm text-muted">{t('joinText')}</p>
        <InstallOptions command={join.command} />
        <p className="text-xs text-muted">{t('joinExpires', { time: fmtDateTime(new Date(join.expiresAt).toISOString(), lang) })} {t('joinSteps')}</p>
      </div>
    </Card>
  );
}

function InstallDialog({ info, node, onClose }: { info: { command: string; expiresAt: number; port: number; reinstall?: boolean }; node?: NodeView; onClose: () => void }) {
  const t = useT();
  const { lang } = useAddon();
  const connected = !!node && node.status === 'online' && !node.installPending;
  return (
    <Modal title={t('installTitle')} size="lg" onClose={onClose} footer={<button className="btn btn-primary" onClick={onClose}>{t('ui.close')}</button>}>
      <div className="stack">
        {info.reinstall && <Notice tone="warn">{t('installReinstall')}</Notice>}
        <ol className="stack-sm text-sm" style={{ paddingLeft: '1.1rem' }}>
          <li>{t('installStep1')}</li>
          <li>{t('installStep2')}</li>
        </ol>
        <InstallOptions command={info.command} />
        <p className="text-xs text-muted">{t('installExpires', { time: fmtDateTime(new Date(info.expiresAt).toISOString(), lang) })}</p>
        <Notice tone="info">{t('installFirewall', { port: info.port })}</Notice>
        <ol className="stack-sm text-sm" style={{ paddingLeft: '1.1rem' }} start={3}><li>{t('installStep3')}</li></ol>
        {connected ? <Notice tone="success" icon="checkCircle">{t('installDone')}</Notice> : <div className="row gap-2 text-sm"><span className="spinner" />{t('installWaiting')}</div>}
      </div>
    </Modal>
  );
}

type DTab = 'overview' | 'ips' | 'config' | 'logs' | 'access';

function DetailDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const q = useFetch<NodeView>(`nodes/${id}`);
  const [tab, setTab] = useState<DTab>('overview');
  useEffect(() => {
    const i = setInterval(q.reload, 5000);
    return () => clearInterval(i);
  }, [q.reload]);
  const n = q.data;
  return (
    <Modal drawer title={n ? `${flag(n.country)} ${n.name}` : t('ui.loading')} onClose={onClose}>
      {!n ? (q.error ? <ErrorBox message={q.error} onRetry={q.reload} /> : <PageSkeleton rows={4} />) : (
        <div className="stack">
          <Tabs<DTab> value={tab} onChange={setTab} tabs={[
            { id: 'overview', label: t('tabOverview'), icon: 'activity' }, { id: 'ips', label: t('tabIps'), icon: 'globe', count: n.ipCount.v4 + n.ipCount.v6 },
            { id: 'config', label: t('tabConfig'), icon: 'settings' }, { id: 'access', label: t('tabAccess'), icon: 'key' }, { id: 'logs', label: t('tabLogs'), icon: 'terminal' },
          ]} />
          {tab === 'overview' && <OverviewTab n={n} />}
          {tab === 'ips' && <IpsTab n={n} />}
          {tab === 'config' && <ConfigTab n={n} onChanged={() => { q.reload(); onChanged(); }} />}
          {tab === 'access' && <AccessTab n={n} />}
          {tab === 'logs' && <LogsTab n={n} />}
        </div>
      )}
    </Modal>
  );
}

function OverviewTab({ n }: { n: NodeView }) {
  const t = useT();
  const { lang } = useAddon();
  const h = n.history ?? [];
  // Écart entre deux points (compteurs cumulés ; une remise à zéro au redémarrage de l'agent compte pour 0).
  const delta = (get: (p: (typeof h)[number]) => number) => h.slice(1).map((p, i) => ({ t: p.t, v: Math.max(0, get(p) - get(h[i])) }));
  const pct = (v: number) => `${v.toFixed(1)} %`;
  const s = n.stats;
  return (
    <div className="stack">
      {h.length < 2 ? <p className="text-sm text-muted">{t('noHistory')}</p> : (
        <div className="two-col">
          <Chart title={t('chartCpu')} points={h.map((p) => ({ t: p.t, v: p.cpu ?? 0 }))} fmt={pct} max={100} />
          <Chart title={t('chartMem')} points={h.map((p) => ({ t: p.t, v: p.mem ?? 0 }))} fmt={pct} max={100} />
          <Chart title={t('chartConns')} points={delta((p) => p.total ?? 0)} fmt={(v) => `${Math.round(v)} /min`} />
          <Chart title={t('chartTraffic')} points={delta((p) => (p.rx + p.tx) / 1e6)} fmt={(v) => `${v < 10 ? v.toFixed(2) : Math.round(v)} Mo/min`} />
        </div>
      )}
      <Card title={t('system')}>
        <dl className="kv">
          <dt>{t('hostname')}</dt><dd>{n.hostInfo?.hostname || '—'}</dd>
          <dt>{t('os')}</dt><dd>{n.hostInfo?.os || '—'}</dd>
          <dt>{t('kernel')}</dt><dd>{n.hostInfo?.kernel || '—'} {n.hostInfo?.arch ? `(${n.hostInfo.arch})` : ''}</dd>
          <dt>{t('load')}</dt><dd>{s?.load?.map((x) => x.toFixed(2)).join(' · ') || '—'}</dd>
          <dt>{t('iface')}</dt><dd>{n.net?.iface ?? '—'}</dd>
          <dt>{t('publicIpv4')}</dt><dd className="mono">{n.net?.publicIpv4 ?? '—'}</dd>
          <dt>{t('publicIpv6')}</dt><dd className="mono">{n.net?.publicIpv6 ?? '—'}</dd>
          <dt>{t('prefix')}</dt><dd className="mono">{n.net?.v6prefix ?? '—'} <span className="text-muted text-xs">{t(`v6.${n.net?.v6mode ?? 'none'}`)}</span></dd>
          <dt>{t('nodeType')}</dt><dd>{n.caps ? t(`type.${n.caps.node_type}`) : '—'}</dd>
          <dt>{t('gateway')}</dt><dd className="mono">{n.caps?.ipv6_gateway ?? '—'}</dd>
          <dt>{t('smtp')}</dt><dd>{n.caps?.smtp_blocked ? t(n.caps.smtp_firewall ? 'smtpBoth' : 'smtpApp') : '—'} <span className="text-muted text-xs">({n.stats?.smtp ?? 0})</span></dd>
          <dt>{t('refused')} / {t('errors')}</dt><dd>{s?.refused ?? 0} / {s?.errors ?? 0}</dd>
        </dl>
      </Card>
      {n.results.length > 0 && (
        <Card title={t('results')}>
          <div className="stack-sm text-sm">
            {[...n.results].reverse().map((r) => (
              <div key={r.id + r.at} className="row-between"><span>{r.action ? t(`a.${r.action}`) : r.id}</span><span className={r.ok ? 'text-muted' : 'error-text'}>{r.message} · {timeAgo(new Date(r.at).toISOString(), lang)}</span></div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

function IpsTab({ n }: { n: NodeView }) {
  const t = useT();
  const [s, setS] = useState('');
  const lines = useMemo(() => (n.lines ?? []).filter((l) => !s || l.egress.includes(s.trim()) || l.username.includes(s.trim())), [n.lines, s]);
  const shown = lines.slice(0, 500);
  return (
    <div className="stack">
      <p className="text-sm text-muted">{t('ipsHint')}</p>
      <div className="row-between gap-2"><SearchInput value={s} onChange={setS} placeholder={t('search')} /><CopyButton text={lines.map((l) => l.egress).join('\n')} /></div>
      {!n.lines?.length ? <p className="text-sm text-muted">{t('noIps')}</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>{t('egress')}</th><th>{t('username')}</th></tr></thead>
            <tbody>
              {shown.map((l) => (
                <tr key={l.username}><td className="mono">{l.egress} {l.rotate && <Badge tone="info">{t('rotating')}</Badge>}</td><td className="mono text-muted">{l.username}</td></tr>
              ))}
            </tbody>
          </table>
          {lines.length > shown.length && <p className="text-xs text-muted">+ {lines.length - shown.length}</p>}
        </div>
      )}
    </div>
  );
}

function ConfigTab({ n, onChanged }: { n: NodeView; onChanged: () => void }) {
  const t = useT();
  const { run, busy, setBusy, confirmEl, api } = useNodeActions(n, onChanged);
  const [f, setF] = useState({ name: n.name, host: n.host, port: String(n.port), ipv6Count: String(n.ipv6Count), ipv4Extra: n.ipv4Extra.join('\n'), ipv6Prefix: n.ipv6Prefix, ipv6Enabled: n.ipv6Enabled, rotationLines: n.rotationLines, ipv4Lines: n.ipv4Lines, color: n.color });
  const [adv, setAdv] = useState<AdvForm>(() => toAdvForm(n.adv));
  const [showAdv, setShowAdv] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.patch(`nodes/${n.id}`, { ...f, port: Number(f.port), ipv6Count: Number(f.ipv6Count), adv: fromAdvForm(adv) });
      toast.success(t('saved'));
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const resync = async () => {
    try {
      await api.post(`nodes/${n.id}/sync`);
      toast.success(t('done'));
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    }
  };
  return (
    <div className="stack">
      <div className="form-grid">
        <Field label={t('name')}><input className="input" value={f.name} maxLength={50} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label={t('port')} hint={t('portHint')}><input className="input" type="number" value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></Field>
        <Field label={t('host')} hint={t('hostHint')}><input className="input mono" value={f.host} placeholder={n.net?.publicIpv4 ?? ''} onChange={(e) => setF({ ...f, host: e.target.value })} /></Field>
        <Field label={t('ipv6Count')} hint={t('ipv6CountHint')}><input className="input" type="number" min={0} max={50000} value={f.ipv6Count} onChange={(e) => setF({ ...f, ipv6Count: e.target.value })} /></Field>
      </div>
      <Switch checked={f.ipv6Enabled} onChange={(v) => setF({ ...f, ipv6Enabled: v })} label={t('ipv6Enabled')} />
      <Switch checked={f.rotationLines} onChange={(v) => setF({ ...f, rotationLines: v })} label={`${t('rotation')} — ${t('rotationHint')}`} />
      <Switch checked={!f.ipv4Lines} onChange={(v) => setF({ ...f, ipv4Lines: !v })} label={`${t('ipv4Lines')} — ${t('ipv4LinesHint')}`} />
      <Field label={t('ipv6Prefix')} hint={t('ipv6PrefixHint')}><input className="input mono" value={f.ipv6Prefix} placeholder={n.net?.v6prefix ?? '2a01:4f8:1:2::/64'} onChange={(e) => setF({ ...f, ipv6Prefix: e.target.value })} /></Field>
      <Field label={t('ipv4Extra')} hint={t('ipv4ExtraHint')}><textarea className="input mono" rows={4} value={f.ipv4Extra} onChange={(e) => setF({ ...f, ipv4Extra: e.target.value })} /></Field>
      <button className="btn btn-outline" style={{ alignSelf: 'flex-start' }} onClick={() => setShowAdv(!showAdv)}><Icon name="settings" size={13} />{t('adv.title')} {showAdv ? '▴' : '▾'}</button>
      {showAdv && <AdvancedFields v={adv} set={setAdv} />}
      <div className="row gap-2" style={{ flexWrap: 'wrap' }}>
        <button className="btn btn-primary" onClick={save} disabled={busy}>{t('save')}</button>
        {n.enrolled && <button className="btn btn-outline" onClick={() => run('resync')} disabled={busy}><Icon name="refresh" size={13} />{t('a.resync')}</button>}
        {n.category && <button className="btn btn-outline" onClick={resync} disabled={busy}><Icon name="layers" size={13} />{t('a.sync')}</button>}
        {n.enrolled && <button className="btn btn-outline" onClick={() => run('diagnose')} disabled={busy}><Icon name="activity" size={13} />{t('a.diagnose')}</button>}
        <button className="btn btn-outline" onClick={() => run('regenerate-ipv6')} disabled={busy || !n.ipv6Enabled}><Icon name="globe" size={13} />{t('a.regenerate-ipv6')}</button>
        <button className="btn btn-outline" onClick={() => run('rotate-credentials')} disabled={busy}><Icon name="key" size={13} />{t('a.rotate-credentials')}</button>
      </div>
      {confirmEl}
    </div>
  );
}

function AccessTab({ n }: { n: NodeView }) {
  const t = useT();
  const host = n.effectiveHost ?? 'HOST';
  const first = n.lines?.find((l) => !l.rotate);
  const example = first ? `http://${first.username}:${n.pass}@${host}:${n.port}` : '';
  return (
    <div className="stack">
      <p className="text-sm text-muted">{t('accessHint')}</p>
      <Notice tone="info" icon="shield">{t('accessRestricted')}</Notice>
      <Field label={t('user')}><div className="cred"><code>{n.user}</code><CopyButton text={n.user} /></div></Field>
      <Field label={t('pass')}><div className="cred"><code>{n.pass}</code><CopyButton text={n.pass} /></div></Field>
      <p className="text-xs text-muted">{t('formats', { u: n.user })}</p>
      {example && <Field label={t('example')}><div className="cred"><code>{example}</code><CopyButton text={example} /></div></Field>}
      <h3 className="text-sm" style={{ fontWeight: 600, marginTop: '0.5rem' }}>{t('cmd.title')}</h3>
      <NodeCommands />
    </div>
  );
}

function LogsTab({ n }: { n: NodeView }) {
  const t = useT();
  const logs = n.logs ?? [];
  if (!logs.length) return <p className="text-sm text-muted">{t('noLogs')}</p>;
  return (
    <div className="logbox mono">
      {[...logs].reverse().map((l, i) => (
        <div key={i} className={`log-${l.level}`}><span className="text-muted">{new Date(l.at).toLocaleTimeString()}</span> {l.msg}</div>
      ))}
    </div>
  );
}
