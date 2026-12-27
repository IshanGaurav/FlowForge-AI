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

  get csrfSecret(): string {
    return this.config.csrfSecret;
  }

  get sessionCookieName(): string {
    return this.config.sessionCookieName;
  }

  get sessionTtlMs(): number {
    return this.config.sessionTtlHours * 60 * 60 * 1000;
  }

  get sessionCookieSecure(): boolean {
    return this.config.sessionCookieSecure;
  }

  get authRateLimitWindowSeconds(): number {
    return this.config.authRateLimitWindowSeconds;
  }

  get authLoginMaxAttemptsPerIp(): number {
    return this.config.authLoginMaxAttemptsPerIp;
  }

  get authLoginMaxAttemptsPerAccount(): number {
    return this.config.authLoginMaxAttemptsPerAccount;
  }

  get authRegisterMaxAttemptsPerIp(): number {
    return this.config.authRegisterMaxAttemptsPerIp;
  }

  get argon2MemoryKib(): number {
    return this.config.argon2MemoryKib;
  }

  get argon2TimeCost(): number {
    return this.config.argon2TimeCost;
  }

  get argon2Parallelism(): number {
    return this.config.argon2Parallelism;
  }

  get argon2MaxConcurrency(): number {
    return this.config.argon2MaxConcurrency;
  }

  get ssePollIntervalMs(): number {
    return this.config.ssePollIntervalMs;
  }

  get sseHeartbeatIntervalMs(): number {
    return this.config.sseHeartbeatIntervalMs;
  }

  get sseReauthIntervalMs(): number {
    return this.config.sseReauthIntervalMs;
  }

  get sseMaxLifetimeMs(): number {
    return this.config.sseMaxLifetimeMs;
  }

  get sseMaxConcurrentPerUser(): number {
    return this.config.sseMaxConcurrentPerUser;
  }

  get sseMaxConcurrentGlobal(): number {
    return this.config.sseMaxConcurrentGlobal;
  }

  get sseBatchSize(): number {
    return this.config.sseBatchSize;
  }

  get credentialEncryptionKeyVersion(): string {
    return this.config.credentialEncryptionKeyVersion;
  }

  get credentialEncryptionKeys(): string {
    return this.config.credentialEncryptionKeys;
  }

  get connectorFixtureModeEnabled(): boolean {
    return this.config.connectorFixtureModeEnabled;
  }

  get connectorLiveWritesEnabled(): boolean {
    return this.config.connectorLiveWritesEnabled;
  }

  get httpConnectorAllowedHosts(): readonly string[] {
    return this.config.httpConnectorAllowedHosts;
  }

  get httpConnectorAllowedPorts(): readonly number[] {
    return this.config.httpConnectorAllowedPorts;
  }

  get connectorMaxRequestsPerWorkspacePerMin(): number {
    return this.config.connectorMaxRequestsPerWorkspacePerMin;
  }

  get connectorMaxRequestsGlobalPerMin(): number {
    return this.config.connectorMaxRequestsGlobalPerMin;
  }

  get webhookRateLimitMaxPerMin(): number {
    return this.config.webhookRateLimitMaxPerMin;
  }

  get aiHostedProvidersEnabled(): boolean {
    return this.config.aiHostedProvidersEnabled;
  }

  get ollamaEnabled(): boolean {
    return this.config.ollamaEnabled;
  }

  get ollamaBaseUrl(): string {
    return this.config.ollamaBaseUrl;
  }

  get aiGlobalMaxRequestsPerHour(): number {
    return this.config.aiGlobalMaxRequestsPerHour;
  }

  get aiGlobalMaxTokensPerHour(): number {
    return this.config.aiGlobalMaxTokensPerHour;
  }

  get aiDefaultWorkspaceMaxRequestsPerHour(): number {
    return this.config.aiDefaultWorkspaceMaxRequestsPerHour;
  }

  get aiDefaultWorkspaceMaxTokensPerHour(): number {
    return this.config.aiDefaultWorkspaceMaxTokensPerHour;
  }

  get aiDefaultAgentMaxTokens(): number {
    return this.config.aiDefaultAgentMaxTokens;
  }

  get aiDefaultCallTimeoutMs(): number {
    return this.config.aiDefaultCallTimeoutMs;
  }

  get aiDefaultTotalTimeoutMs(): number {
    return this.config.aiDefaultTotalTimeoutMs;
  }

  get mcpServerEnabled(): boolean {
    return this.config.mcpServerEnabled;
  }

  get otelEnabled(): boolean {
    return this.config.otelEnabled;
  }

  get otelExporterEndpoint(): string {
    return this.config.otelExporterEndpoint;
  }

  get otelSampleRatio(): number {
    return this.config.otelSampleRatio;
  }

  get metricsScrapeToken(): string {
    return this.config.metricsScrapeToken;
  }

  get metricsAdditionalTrustedHosts(): readonly string[] {
    return this.config.metricsAdditionalTrustedHosts;
  }

  get metricsAllowSelfIpHost(): boolean {
    return this.config.metricsAllowSelfIpHost;
  }
}
