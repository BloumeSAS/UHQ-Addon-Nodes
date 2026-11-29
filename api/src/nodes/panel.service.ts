import { Injectable, Logger } from '@nestjs/common';

export interface SyncLine {
  url: string;
  host: string;
  port: number;
  egress: string;
  country?: string | null;
}

/** Appels serveur-à-serveur vers le panel (clé API maître, `/api/v1/nodes/*`). */
@Injectable()
export class PanelService {
  private readonly logger = new Logger(PanelService.name);

  private get url(): string {
    return (process.env.PANEL_URL ?? 'http://localhost:8000').replace(/\/+$/, '');
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const key = process.env.PANEL_API_KEY ?? '';
    if (!key) throw new Error('PANEL_API_KEY absente : impossible de parler au panel.');
    const res = await fetch(`${this.url}/api/v1/nodes/${path}`, {
      method,
      headers: { 'X-API-Key': key, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(180_000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.message ? String(json.message) : `HTTP ${res.status}`);
    return json as T;
  }

  pools() {
    return this.call<{ data: string[] }>('GET', 'pools').then((r) => r.data ?? []);
  }

  createCategory(nodeId: string, name: string, color: string) {
    return this.call<{ name: string }>('POST', 'category', { nodeId, name, color }).then((r) => r.name);
  }

  /** Catégorie commune : créée si elle n'existe pas, sinon réutilisée telle quelle. */
  sharedCategory(name: string) {
    return this.call<{ name: string }>('POST', 'category', { shared: true, name }).then((r) => r.name);
  }

  sync(nodeId: string, pool: string, online: boolean, lines: SyncLine[]) {
    return this.call<{ poolMissing?: boolean; total?: number; added?: number; removed?: number }>('POST', 'sync', { nodeId, pool, online, lines });
  }

  remove(nodeId: string, pool: string | null, deletePool: boolean) {
    return this.call<{ removed: number; poolDeleted: boolean }>('POST', 'remove', { nodeId, pool, deletePool });
  }

  /** IP publiques du panel (IPv4 + IPv6) : seules autorisées à se connecter au proxy des nodes. */
  async publicIps(): Promise<string[]> {
    const get = (u: string) =>
      fetch(u, { signal: AbortSignal.timeout(6000) })
        .then((r) => (r.ok ? r.text() : ''))
        .then((t) => t.trim())
        .catch(() => '');
    const ips = await Promise.all([get('https://api.ipify.org'), get('https://api6.ipify.org')]);
    return ips.filter((ip) => /^[0-9a-f:.]+$/i.test(ip) && ip.length <= 45);
  }

  /** Pays d'une IP (ip-api.com), null si inconnu. */
  async country(ip: string): Promise<string | null> {
    try {
      const r = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=countryCode`, { signal: AbortSignal.timeout(6000) });
      const j: any = await r.json();
      return /^[A-Z]{2}$/.test(String(j?.countryCode ?? '')) ? j.countryCode : null;
    } catch {
      return null;
    }
  }
}
