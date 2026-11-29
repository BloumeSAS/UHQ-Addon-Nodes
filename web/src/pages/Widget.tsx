import { useEffect } from 'react';
import { useAddon } from '../context';
import { useT } from '../i18n';
import { useFetch } from '../lib/api';
import { Icon } from '../components/icons';
import type { NodeView } from './Nodes';

/** Résumé compact (tableau de bord du panel) : nodes en ligne, IP disponibles. Rien pour un non-admin. */
export default function Widget() {
  const { token, role } = useAddon();
  const t = useT();
  const q = useFetch<{ nodes: NodeView[] }>(token && role === 'ADMIN' ? 'nodes' : null);
  useEffect(() => {
    document.body.style.background = 'transparent';
    const id = setInterval(q.reload, 15000);
    return () => clearInterval(id);
  }, [q.reload]);
  const nodes = q.data?.nodes ?? [];
  if (!nodes.length) return null;
  const on = nodes.filter((n) => n.status === 'online').length;
  const ips = nodes.reduce((s, n) => s + n.ipCount.v4 + n.ipCount.v6, 0);
  return (
    <div className="widget row gap-2" style={{ flexWrap: 'wrap', padding: '0.4rem' }}>
      <span className={`badge ${on === nodes.length ? 'badge-good' : 'badge-warn'}`}><Icon name="server" size={12} />{t('wNodes', { on, all: nodes.length })}</span>
      <span className="badge badge-info"><Icon name="globe" size={12} />{t('wIps', { n: ips.toLocaleString() })}</span>
      {nodes.filter((n) => n.status !== 'online').map((n) => (
        <span key={n.id} className={`badge ${n.status === 'pending' ? '' : 'badge-bad'}`}>{n.name} · {t(`status.${n.status}`)}</span>
      ))}
    </div>
  );
}
