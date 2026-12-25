import { Injectable } from '@nestjs/common';
import type { ApiConfig } from './env';

export const API_CONFIG_TOKEN = Symbol('API_CONFIG_TOKEN');

@Injectable()
export class ApiConfigService {
  constructor(private readonly config: ApiConfig) {}

  get values(): ApiConfig {
    return this.config;
  }

  get nodeEnv(): ApiConfig['nodeEnv'] {
    return this.config.nodeEnv;
  }

  get logLevel(): ApiConfig['logLevel'] {
    return this.config.logLevel;
  }

  get host(): string {
    return this.config.host;
  }

  get port(): number {
    return this.config.port;
  }

  get databaseUrl(): string {
    return this.config.databaseUrl;
  }

  get valkeyUrl(): string {
    return this.config.valkeyUrl;
  }

  get corsAllowedOrigins(): readonly string[] {
    return this.config.corsAllowedOrigins;
  }

  get healthCheckTimeoutMs(): number {
    return this.config.healthCheckTimeoutMs;
  }
}
