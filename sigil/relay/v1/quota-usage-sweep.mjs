// Deletes old rate-limit counters. A counter is one row per scope and minute,
// and nothing reads it once that minute is over. The public listener counts
// per visitor, so without this anyone on the internet could grow the table.
export const QUOTA_USAGE_KEEP_MS = 60 * 60_000;

export async function runQuotaUsagePass({ repository, now = new Date() }) {
  if (typeof repository?.deleteQuotaUsageBefore !== 'function') return 0;
  return repository.deleteQuotaUsageBefore(new Date(now.getTime() - QUOTA_USAGE_KEEP_MS));
}

export function startQuotaUsageSweep({ repository, intervalMs = 10 * 60_000, logger = console }) {
  const timer = setInterval(async () => {
    try {
      await runQuotaUsagePass({ repository });
    } catch (error) {
      logger?.error?.(`quota usage sweep pass failed: ${error?.message ?? error}`);
    }
  }, intervalMs).unref();
  timer.stop = () => clearInterval(timer);
  return timer;
}
