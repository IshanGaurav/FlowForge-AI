import { Inject, Injectable } from '@nestjs/common';
import { FlowForgeMetrics, type DurableMetricsSnapshot } from '@flowforge/telemetry';
import { DatabaseService } from '../infrastructure/database/database.service';

@Injectable()
export class MetricsService {
  readonly metrics: FlowForgeMetrics;
  private lastDurableRefreshMs = 0;
  private readonly durableRefreshTtlMs = 5_000;

  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {
    this.metrics = new FlowForgeMetrics({ service: '@flowforge/api', collectDefaults: true });
  }

  async refreshDurableGaugesIfStale(): Promise<void> {
    const now = Date.now();
    if (now - this.lastDurableRefreshMs < this.durableRefreshTtlMs) {
      return;
    }
    this.lastDurableRefreshMs = now;
    try {
      const db = this.database.getClient();
      const [outboxGroups, nodeGroups, approvalGroups, effectGroups] = await Promise.all([
        db.outbox.groupBy({ by: ['status'], _count: { _all: true } }),
        db.nodeRun.groupBy({
          by: ['status'],
          where: {
            status: {
              in: ['PENDING', 'READY', 'RUNNING', 'RETRY_WAIT', 'WAITING_APPROVAL', 'NEEDS_REVIEW'],
            },
          },
          _count: { _all: true },
        }),
        db.approval.groupBy({ by: ['status'], _count: { _all: true } }),
        db.effect.groupBy({ by: ['status'], _count: { _all: true } }),
      ]);

      let outboxPending = 0;
      let outboxFailed = 0;
      for (const row of outboxGroups) {
        if (row.status === 'PENDING' || row.status === 'CLAIMED') {
          outboxPending += row._count._all;
        } else if (row.status === 'FAILED') {
          outboxFailed += row._count._all;
        }
      }

      const nodeRunsByStatus: Record<string, number> = {};
      for (const row of nodeGroups) {
        nodeRunsByStatus[row.status] = row._count._all;
      }

      const approvalsByStatus: Record<string, number> = {};
      for (const row of approvalGroups) {
        approvalsByStatus[row.status] = row._count._all;
      }

      const effectsByStatus: Record<string, number> = {};
      let effectsUnresolved = 0;
      for (const row of effectGroups) {
        effectsByStatus[row.status] = row._count._all;
        if (row.status === 'IN_FLIGHT' || row.status === 'NEEDS_REVIEW') {
          effectsUnresolved += row._count._all;
        }
      }

      const snapshot: DurableMetricsSnapshot = {
        outboxPending,
        outboxFailed,
        nodeRunsByStatus,
        approvalsByStatus,
        effectsUnresolved,
        effectsByStatus,
      };
      this.metrics.updateDurableGauges(snapshot);
    } catch {
      // Observability gauge failure must never break API or scrape responses.
    }
  }

  async renderPrometheus(): Promise<string> {
    await this.refreshDurableGaugesIfStale();
    return this.metrics.renderPrometheus();
  }
}
