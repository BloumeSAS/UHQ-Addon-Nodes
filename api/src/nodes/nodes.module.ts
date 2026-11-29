import { Module } from '@nestjs/common';
import { PanelAuthService } from '../auth/panel-auth.service';
import { AgentController } from './agent.controller';
import { NodesController } from './nodes.controller';
import { NodesService } from './nodes.service';
import { PanelService } from './panel.service';
import { StoreService } from './store.service';

@Module({
  controllers: [NodesController, AgentController],
  providers: [StoreService, PanelService, NodesService, PanelAuthService],
  exports: [StoreService, PanelAuthService],
})
export class NodesModule {}
