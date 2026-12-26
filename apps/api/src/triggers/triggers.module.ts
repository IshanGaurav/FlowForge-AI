import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TriggersController } from './triggers.controller';
import { TriggersService } from './triggers.service';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  imports: [AuthModule],
  controllers: [TriggersController, WebhooksController],
  providers: [TriggersService, WebhooksService],
  exports: [TriggersService, WebhooksService],
})
export class TriggersModule {}
