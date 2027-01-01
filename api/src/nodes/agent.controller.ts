import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, NotFoundException, Param, Post, Query, Req, Res, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { NodesService } from './nodes.service';

/**
 * API des agents (les serveurs des nodes). Jamais appelée par un navigateur.
 *  - install.sh / files : jeton d'installation à usage unique (2 h), ou secret de la node (mises à jour) ;
 *  - enroll : échange le jeton contre un secret propre à la node (le jeton est alors invalidé) ;
 *  - heartbeat : secret de la node (en-tête Authorization), renvoie configuration et commandes.
 * Tentatives limitées par IP (jetons devinés).
 */
@Controller('api/agent')
export class AgentController {
  private readonly fails = new Map<string, { n: number; at: number }>();

  constructor(private readonly nodes: NodesService) {}

  private ip(req: Request): string {
    // Dernière valeur seulement : elle est écrite par le reverse proxy (ou le panel) ; les précédentes viennent de l'appelant.
    const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim();
    return fwd || String(req.socket.remoteAddress ?? '');
  }

  private guard(req: Request) {
    const ip = this.ip(req);
    const f = this.fails.get(ip);
    if (f && Date.now() - f.at < 15 * 60_000 && f.n >= 20) throw new ForbiddenException('Trop de tentatives');
  }

  private fail(req: Request) {
    const ip = this.ip(req);
    const f = this.fails.get(ip);
    this.fails.set(ip, f && Date.now() - f.at < 15 * 60_000 ? { n: f.n + 1, at: f.at } : { n: 1, at: Date.now() });
    if (this.fails.size > 5000) this.fails.delete(this.fails.keys().next().value!);
  }

  private bearer(h: string | undefined) {
    const v = String(h ?? '');
    return v.startsWith('Bearer ') ? v.slice(7).trim() : '';
  }

  /** Vérification de joignabilité (script d'installation) : aucune donnée. */
  @Get('ping')
  ping() {
    return { ok: true };
  }

  @Get('install.sh')
  install(@Req() req: Request, @Query('t') t: string, @Res() res: Response) {
    this.guard(req);
    if (!this.nodes.tokenValid(String(t ?? ''))) {
      this.fail(req);
      res.status(404).type('text/plain').send('echo "Jeton d\'installation invalide ou expiré : générez une nouvelle commande dans le panel." >&2; exit 1\n');
      return;
    }
    res.type('text/x-shellscript').send(this.nodes.installScript(String(t)));
  }

  @Get('files/:name')
  file(@Req() req: Request, @Param('name') name: string, @Query('t') t: string, @Headers('authorization') auth: string, @Res() res: Response) {
    this.guard(req);
    const ok = (t && this.nodes.tokenValid(String(t))) || this.nodes.bySecret(this.bearer(auth));
    if (!ok) {
      this.fail(req);
      throw new NotFoundException();
    }
    res.type('application/octet-stream').send(this.nodes.agentFile(name));
  }

  /** Progression du script d'installation (page Nodes : « installation en cours »). */
  @Post('progress')
  @HttpCode(200)
  progress(@Req() req: Request, @Body() body: any) {
    this.guard(req);
    if (!this.nodes.progress(String(body?.token ?? ''), body)) {
      this.fail(req);
      throw new NotFoundException();
    }
    return { ok: true };
  }

  @Post('enroll')
  @HttpCode(200)
  enroll(@Req() req: Request, @Body() body: any) {
    this.guard(req);
    const r = this.nodes.enroll(String(body?.token ?? ''), body);
    if (!r) {
      this.fail(req);
      throw new ForbiddenException("Jeton d'installation invalide ou expiré");
    }
    return r;
  }

  @Post('heartbeat')
  @HttpCode(200)
  heartbeat(@Req() req: Request, @Headers('authorization') auth: string, @Body() body: any) {
    this.guard(req);
    const n = this.nodes.bySecret(this.bearer(auth));
    if (!n) {
      this.fail(req);
      throw new UnauthorizedException('Node inconnue');
    }
    return this.nodes.heartbeat(n, body ?? {});
  }
}
