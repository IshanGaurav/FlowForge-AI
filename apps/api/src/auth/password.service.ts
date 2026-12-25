import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { PASSWORD_MAX_LENGTH } from '@flowforge/contracts';
import { isArgon2idHashFormat } from '@flowforge/database';
import { ApiConfigService } from '../config/api-config.service';

@Injectable()
export class PasswordService implements OnModuleInit {
  private activeOperations = 0;
  private readonly waiters: Array<() => void> = [];
  private dummyHash: string | undefined;

  constructor(@Inject(ApiConfigService) private readonly config: ApiConfigService) {}

  async onModuleInit(): Promise<void> {
    await this.ensureDummyHash();
  }

  private get hashOptions() {
    return {
      algorithm: Algorithm.Argon2id,
      memoryCost: this.config.argon2MemoryKib,
      timeCost: this.config.argon2TimeCost,
      parallelism: this.config.argon2Parallelism,
    };
  }

  private async ensureDummyHash(): Promise<string> {
    if (!this.dummyHash) {
      this.dummyHash = await this.withSemaphore(() =>
        hash('flowforge-timing-equalization-dummy-value-never-valid', this.hashOptions),
      );
    }
    return this.dummyHash;
  }

  private async withSemaphore<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeOperations >= this.config.argon2MaxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }

    this.activeOperations += 1;
    try {
      return await fn();
    } finally {
      this.activeOperations -= 1;
      const next = this.waiters.shift();
      next?.();
    }
  }

  async hashPassword(password: string): Promise<string> {
    if (password.length > PASSWORD_MAX_LENGTH) {
      throw new Error('Password exceeds maximum allowed length');
    }
    return this.withSemaphore(() => hash(password, this.hashOptions));
  }

  /**
   * Verifies a password against a stored Argon2id PHC hash.
   * Rejects non-Argon2id / locked dev seed sentinels while still performing a dummy
   * Argon2id verification to mitigate user-enumeration timing discrepancies.
   */
  async verifyPassword(storedHash: string | null | undefined, candidate: string): Promise<boolean> {
    if (candidate.length === 0 || candidate.length > PASSWORD_MAX_LENGTH) {
      return false;
    }

    const usableHash =
      typeof storedHash === 'string' && isArgon2idHashFormat(storedHash) ? storedHash : null;
    const targetHash = usableHash ?? (await this.ensureDummyHash());

    let matches = false;
    try {
      matches = await this.withSemaphore(() => verify(targetHash, candidate));
    } catch {
      matches = false;
    }

    return usableHash !== null && matches;
  }
}
