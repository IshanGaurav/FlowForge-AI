import { DynamicModule, Global, Module } from '@nestjs/common';
import { ApiConfigService } from './api-config.service';
import type { ApiConfig } from './env';

@Global()
@Module({})
export class ConfigModule {
  static forRoot(config: ApiConfig): DynamicModule {
    return {
      module: ConfigModule,
      providers: [
        {
          provide: ApiConfigService,
          useValue: new ApiConfigService(config),
        },
      ],
      exports: [ApiConfigService],
    };
  }
}
