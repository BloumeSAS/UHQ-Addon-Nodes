import { useEffect, useMemo, useState } from 'react';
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
  ipv4Extra: string[]; ipv6Enabled: boolean; ipv6Prefix: string; ipv6Count: number; rotationLines: boolean;
  category: string | null; color: string; lastSeen: number | null; version: string | null; latestVersion: string; updateAvailable: boolean;
  stats: { cpu: number | null; cpus: number; load: number[]; mem: { total: number; used: number } | null; disk: { total: number; used: number } | null; uptime: number; conns: number; total: number; rx: number; tx: number; refused: number; errors: number; smtp?: number; proxy: boolean } | null;
  net: { ipv4: string[]; publicIpv4: string | null; publicIpv6: string | null; v6prefix: string | null; v6mode: 'routed' | 'ndp' | 'failed' | 'none'; v6listed: number; iface: string | null } | null;
  hostInfo: { hostname?: string; os?: string | null; kernel?: string; arch?: string } | null;
  country: string | null; ipCount: { v4: number; v6: number };
  caps: { node_type: 'dual-stack' | 'ipv4-only' | 'ipv6-only' | 'none'; ipv4_addresses: string[]; ipv6_prefix: string | null; ipv6_mode: string; ipv6_gateway: string | null; ipv6_repaired: boolean; smtp_blocked: boolean; smtp_firewall: boolean } | null;
  sync: { at: number; ok: boolean; total: number; message: string } | null;
  results: { id: string; action: string; ok: boolean; message: string; at: number }[];
  pendingCommands: string[];
  history?: { t: number; cpu: number | null; mem: number | null; conns: number; rx: number; tx: number }[];
  logs?: { at: number; level: string; msg: string }[];
  lines?: { egress: string; username: string; rotate: boolean }[];
}
interface ListResp { nodes: NodeView[]; agentVersion: string; configured: boolean }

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
function Spark({ values, height = 70 }: { values: number[]; height?: number }) {
  if (values.length < 2) return <div className="text-xs text-muted">—</div>;
  const w = 300;
  const max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${height - (v / max) * (height - 4) - 2}`).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${height}`} width="100%" height={height} preserveAspectRatio="none" role="img">
      <polyline points={`0,${height} ${pts} ${w},${height}`} fill="var(--primary)" opacity="0.12" stroke="none" />
      <polyline points={pts} fill="none" stroke="var(--primary)" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

const STATUS_TONE = { online: 'good', offline: 'bad', pending: 'warn' } as const;

export default function Nodes() {
  const { token, role } = useAddon();
  const t = useT();
  const q = useFetch<ListResp>(token && role === 'ADMIN' ? 'nodes' : null);
  const [adding, setAdding] = useState(false);
  const [install, setInstall] = useState<{ nodeId: string; command: string; expiresAt: number; port: number; reinstall?: boolean } | null>(null);
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    const id = setInterval(q.reload, 5000);
    return () => clearInterval(id);
  }, [q.reload]);

  if (!token) return <div className="page"><Empty icon="key" title={t('noToken')} text={t('noTokenText')} /></div>;
  if (role !== 'ADMIN') return <div className="page"><Empty icon="ban" title={t('noAdmin')} text={t('noAdminText')} /></div>;
  if (q.loading && !q.data) return <div className="page"><PageSkeleton /></div>;
  if (q.error && !q.data) return <div className="page"><ErrorBox message={q.error} onRetry={q.reload} /></div>;
  const { nodes, configured } = q.data!;
  const online = nodes.filter((n) => n.status === 'online');
  const ips = online.reduce((s, n) => s + n.ipCount.v4 + n.ipCount.v6, 0);

  return (
    <div className="page stack">
      <div className="page-head">
        <div><h1 className="page-title">{t('title')}</h1><p className="page-sub">{t('sub')}</p></div>
        <button className="btn btn-primary" disabled={!configured} onClick={() => setAdding(true)}><Icon name="plus" size={15} />{t('add')}</button>
      </div>
      {!configured ? <Notice tone="warn" icon="settings">{t('notConfigured')}</Notice> : <Notice tone="info" icon="settings">{t('settingsHint')}</Notice>}
      {nodes.length > 0 && (
        <div className="stat-grid">
          <Stat label={t('stNodes')} value={`${online.length} / ${nodes.length}`} tone={online.length === nodes.length ? 'good' : 'warn'} />
          <Stat label={t('stIps')} value={ips.toLocaleString()} tone="primary" />
          <Stat label={t('stConns')} value={online.reduce((s, n) => s + (n.stats?.conns ?? 0), 0).toLocaleString()} />
          <Stat label={t('stTraffic')} value={fmtBytes(online.reduce((s, n) => s + (n.stats ? n.stats.rx + n.stats.tx : 0), 0))} />
        </div>
      )}
      {nodes.length === 0 ? (
        <Card><Empty icon="server" title={t('emptyTitle')} text={t('emptyText')} action={configured ? <button className="btn btn-primary" onClick={() => setAdding(true)}><Icon name="plus" size={15} />{t('add')}</button> : undefined} /></Card>
      ) : (
        <div className="node-grid">
          {nodes.map((n) => (
            <NodeCard key={n.id} n={n} onChanged={q.reload} onDetail={() => setDetail(n.id)} onInstall={(r) => setInstall({ nodeId: n.id, ...r, port: n.port, reinstall: n.enrolled })} />
          ))}
        </div>
      )}
      {adding && <AddDialog onClose={() => setAdding(false)} onCreated={(r) => { setAdding(false); setInstall(r); q.reload(); }} />}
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
          {n.updateAvailable && <Badge tone="info" icon="upload">{t('updateAvail', { v: n.latestVersion })}</Badge>}
          {n.caps && n.caps.node_type !== 'none' && <Badge tone="primary">{t(`type.${n.caps.node_type}`)}</Badge>}
        </div>
      </header>

      {n.status !== 'pending' && n.caps?.ipv6_mode === 'failed' && n.ipv6Enabled && <Notice tone="warn">{t('v6failedHint', { p: n.caps.ipv6_prefix ?? '' })}</Notice>}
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
          n.sync && <span className={`text-xs ${n.sync.ok ? 'text-muted' : 'error-text'}`}>{t(n.sync.ok ? 'syncOk' : 'syncErr', { msg: n.sync.message })}</span>
        ) : (
          <>
            <span className="text-xs text-muted">{t('noCategory')}</span>
            <button className="btn btn-primary btn-sm" onClick={createCategory} disabled={busy}><Icon name="layers" size={13} />{t('createCategory')}</button>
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

function AddDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (r: { nodeId: string; command: string; expiresAt: number; port: number }) => void }) {
  const t = useT();
  const api = useApi();
  const [f, setF] = useState({ name: '', port: '', ipv6Count: '', ipv4Extra: '', ipv6Prefix: '', ipv6Enabled: true });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const body: any = { name: f.name, ipv4Extra: f.ipv4Extra, ipv6Prefix: f.ipv6Prefix, ipv6Enabled: f.ipv6Enabled };
      if (f.port) body.port = Number(f.port);
      if (f.ipv6Count) body.ipv6Count = Number(f.ipv6Count);
      const r = await api.post<{ node: NodeView; command: string; expiresAt: number }>('nodes', body);
      onCreated({ nodeId: r.node.id, command: r.command, expiresAt: r.expiresAt, port: r.node.port });
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t('addTitle')} onClose={onClose} busy={busy} footer={<><button className="btn btn-outline" onClick={onClose}>{t('ui.cancel')}</button><button className="btn btn-primary" onClick={submit} disabled={busy}>{t('create')}</button></>}>
      <div className="stack">
        <Field label={t('name')}><input className="input" value={f.name} maxLength={50} placeholder={t('namePh')} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus /></Field>
        <div className="form-grid">
          <Field label={t('port')} hint={t('portHint')}><input className="input" type="number" min={1024} max={65535} placeholder="28900" value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></Field>
          <Field label={t('ipv6Count')} hint={t('ipv6CountHint')}><input className="input" type="number" min={0} max={5000} placeholder="256" value={f.ipv6Count} onChange={(e) => setF({ ...f, ipv6Count: e.target.value })} /></Field>
        </div>
        <Switch checked={f.ipv6Enabled} onChange={(v) => setF({ ...f, ipv6Enabled: v })} label={t('ipv6Enabled')} />
        <Field label={t('ipv6Prefix')} hint={t('ipv6PrefixHint')}><input className="input mono" value={f.ipv6Prefix} placeholder="2a01:4f8:1:2::/64" onChange={(e) => setF({ ...f, ipv6Prefix: e.target.value })} /></Field>
        <Field label={t('ipv4Extra')} hint={t('ipv4ExtraHint')}><textarea className="input mono" rows={3} value={f.ipv4Extra} onChange={(e) => setF({ ...f, ipv4Extra: e.target.value })} /></Field>
      </div>
    </Modal>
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
        <div className="cred"><code>{info.command}</code><CopyButton text={info.command} /></div>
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
  const rate = h.slice(1).map((p, i) => Math.max(0, (p.rx + p.tx - (h[i].rx + h[i].tx)) / 1e6));
  const s = n.stats;
  return (
    <div className="stack">
      {h.length < 2 ? <p className="text-sm text-muted">{t('noHistory')}</p> : (
        <div className="two-col">
          <Card title={t('chartCpu')}><Spark values={h.map((p) => p.cpu ?? 0)} /></Card>
          <Card title={t('chartMem')}><Spark values={h.map((p) => p.mem ?? 0)} /></Card>
          <Card title={t('chartConns')}><Spark values={h.map((p) => p.conns)} /></Card>
          <Card title={t('chartTraffic')}><Spark values={rate} /></Card>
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
  const [f, setF] = useState({ name: n.name, host: n.host, port: String(n.port), ipv6Count: String(n.ipv6Count), ipv4Extra: n.ipv4Extra.join('\n'), ipv6Prefix: n.ipv6Prefix, ipv6Enabled: n.ipv6Enabled, rotationLines: n.rotationLines, color: n.color });
  const save = async () => {
    setBusy(true);
    try {
      await api.patch(`nodes/${n.id}`, { ...f, port: Number(f.port), ipv6Count: Number(f.ipv6Count) });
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
        <Field label={t('ipv6Count')} hint={t('ipv6CountHint')}><input className="input" type="number" min={0} max={5000} value={f.ipv6Count} onChange={(e) => setF({ ...f, ipv6Count: e.target.value })} /></Field>
      </div>
      <Switch checked={f.ipv6Enabled} onChange={(v) => setF({ ...f, ipv6Enabled: v })} label={t('ipv6Enabled')} />
      <Switch checked={f.rotationLines} onChange={(v) => setF({ ...f, rotationLines: v })} label={`${t('rotation')} — ${t('rotationHint')}`} />
      <Field label={t('ipv6Prefix')} hint={t('ipv6PrefixHint')}><input className="input mono" value={f.ipv6Prefix} placeholder={n.net?.v6prefix ?? '2a01:4f8:1:2::/64'} onChange={(e) => setF({ ...f, ipv6Prefix: e.target.value })} /></Field>
      <Field label={t('ipv4Extra')} hint={t('ipv4ExtraHint')}><textarea className="input mono" rows={4} value={f.ipv4Extra} onChange={(e) => setF({ ...f, ipv4Extra: e.target.value })} /></Field>
      <div className="row gap-2" style={{ flexWrap: 'wrap' }}>
        <button className="btn btn-primary" onClick={save} disabled={busy}>{t('save')}</button>
        {n.enrolled && <button className="btn btn-outline" onClick={() => run('resync')} disabled={busy}><Icon name="refresh" size={13} />{t('a.resync')}</button>}
        {n.category && <button className="btn btn-outline" onClick={resync} disabled={busy}><Icon name="layers" size={13} />{t('a.sync')}</button>}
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
