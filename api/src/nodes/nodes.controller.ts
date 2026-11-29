import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { PanelAuthService } from '../auth/panel-auth.service';
import { NodesService } from './nodes.service';

/**
 * API d'administration (ADMIN uniquement, rôle vérifié PAR LE PANEL à chaque appel). Les réglages globaux sont édités dans le
 * panel (Paramètres → Extensions → Nodes) via /api/settings ; la page de l'addon gère les nodes (ajout, actions, catégorie).
 */
@Controller('api')
export class NodesController {
  constructor(private readonly nodes: NodesService, private readonly auth: PanelAuthService) {}

  /** ADMIN vérifié par le panel ; son navigateur sert aussi à détecter l'adresse publique (panel ou addon). */
  private async admin(req: Request) {
    await this.auth.requireAdmin(req);
    this.nodes.observeOrigin(req);
  }

  @Get('settings')
  async getSettings(@Req() req: Request) {
    await this.admin(req);
    return { ...this.nodes.settings, agentVersion: this.nodes.agentVersion, agentBase: this.nodes.agentBase() };
  }

  @Put('settings')
  async putSettings(@Req() req: Request, @Body() body: any) {
    await this.admin(req);
    return { ...this.nodes.updateSettings(body ?? {}), agentVersion: this.nodes.agentVersion, agentBase: this.nodes.agentBase() };
  }

  @Get('nodes')
  async list(@Req() req: Request) {
    await this.admin(req);
    const configured = !!this.nodes.agentBase();
    return { nodes: this.nodes.list(), installs: this.nodes.installsView(), agentVersion: this.nodes.agentVersion, configured, join: configured ? this.nodes.joinCommand() : null };
  }

  /** Nouvelle commande d'installation (l'ancienne cesse de fonctionner). */
  @Post('nodes/join/renew')
  async renewJoin(@Req() req: Request) {
    await this.admin(req);
    return this.nodes.joinCommand(true);
  }

  @Get('nodes/:id')
  async one(@Req() req: Request, @Param('id') id: string) {
    await this.admin(req);
    return this.nodes.view(this.nodes.get(id), true);
  }

  @Post('nodes')
  async create(@Req() req: Request, @Body() body: any) {
    await this.admin(req);
    return this.nodes.create(body ?? {});
  }

  @Patch('nodes/:id')
  async update(@Req() req: Request, @Param('id') id: string, @Body() body: any) {
    await this.admin(req);
    return this.nodes.update(id, body ?? {});
  }

  @Post('nodes/:id/install')
  async install(@Req() req: Request, @Param('id') id: string) {
    await this.admin(req);
    return this.nodes.reinstall(id);
  }

  @Post('nodes/:id/action')
  async action(@Req() req: Request, @Param('id') id: string, @Body() body: { action?: string }) {
    await this.admin(req);
    return this.nodes.action(id, String(body?.action ?? ''));
  }

  @Post('nodes/:id/category')
  async category(@Req() req: Request, @Param('id') id: string) {
    await this.admin(req);
    return this.nodes.createCategory(id);
  }

  @Post('nodes/:id/shared-category')
  async sharedCategory(@Req() req: Request, @Param('id') id: string) {
    await this.admin(req);
    return this.nodes.useSharedCategory(id);
  }

  @Post('nodes/:id/sync')
  async sync(@Req() req: Request, @Param('id') id: string) {
    await this.admin(req);
    const n = this.nodes.get(id);
    await this.nodes.syncNode(n, true);
    return this.nodes.view(n);
  }

  @Delete('nodes/:id')
  async remove(@Req() req: Request, @Param('id') id: string, @Query('uninstall') uninstall?: string, @Query('deleteCategory') deleteCategory?: string) {
    await this.admin(req);
    return this.nodes.remove(id, { uninstall: uninstall === '1', deleteCategory: deleteCategory === '1' });
  }
}
