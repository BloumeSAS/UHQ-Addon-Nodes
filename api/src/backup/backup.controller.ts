import { Body, Controller, Get, Headers, Logger, Post } from '@nestjs/common';
import { PanelAuthService } from '../auth/panel-auth.service';
import { StoreService } from '../nodes/store.service';

/** Sauvegarde / restauration pour le panel (déclaré dans uhq-manifest.json). Auth : X-Panel-Key. */
@Controller('api/backup')
export class BackupController {
  private readonly logger = new Logger(BackupController.name);

  constructor(private readonly store: StoreService, private readonly auth: PanelAuthService) {}

  @Get('export')
  export(@Headers('x-panel-key') key: string) {
    this.auth.requirePanelKey(key);
    return { ...this.store.data, exportedAt: new Date().toISOString() };
  }

  @Post('import')
  import(@Headers('x-panel-key') key: string, @Body() body: any) {
    this.auth.requirePanelKey(key);
    const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});
    this.store.restore({ settings: body?.settings, nodes: obj(body?.nodes) });
    this.logger.log(`Backup import: ${Object.keys(obj(body?.nodes)).length} nodes`);
    return { success: true, restored: Object.keys(obj(body?.nodes)).length };
  }
}
