// Worker that delivers queued `board_notify` jobs from `relay_jobs`.
// Patterned after resend-worker.mjs: claims with a lease, runs pre-send
// membership/config checks, sends, and finalizes the job + board_wakes row in
// one transaction.
import { ADDRESS, sendProviderEmail } from '../../bridges/v1/email-transport.mjs';
import { buildBoardPointerEmail } from './board-notify-email.mjs';
import { boardStore } from './board-store.mjs';

export const EMAIL_BACKOFF_MS = Object.freeze([30_000, 120_000, 600_000, 3_600_000, 21_600_000]);
export const EMAIL_MAX_ATTEMPTS = 6;
// While a redelivery of this wake holds its dispatch lock, the job waits this long and tries again.
export const DISPATCH_LOCK_RETRY_MS = 30_000;
const JOB_TYPE = 'board_notify';

function counts() {
  return { claimed: 0, sent: 0, refused: 0, requeued: 0, deadLettered: 0, rejected: 0 };
}

export function jitteredDelayMs(baseMs, randomFn = Math.random) {
  return Math.round(baseMs * (0.8 + randomFn() * 0.4));
}

async function finalizeWakeJob(repository, row, jobState, jobPatch, wakePatch, now) {
  return repository.withTransaction(async (client) => {
    const finalized = await repository.finalizeRelayJob(JOB_TYPE, row.id, row.claimToken, jobState, jobPatch, client);
    if (finalized.updated && wakePatch) {
      await boardStore.finishWake(client, { wakeId: row.payload.wake_id, ...wakePatch, now });
    }
    return finalized;
  });
}

async function preSendFailure(repository, notifyConfig, payload) {
  const ep = notifyConfig?.endpoints?.get(payload.target_endpoint_id);
  if (!ep || ep.channel === 'none') return 'notify_disabled';
  if (ep.channel !== 'email' || !ep.email?.to || !notifyConfig.email) return 'notify_not_configured';

  // A wake queued before the board was archived or deleted is not sent.
  if (!(await boardStore.boardIsOpen(repository.pool, payload.board_id))) return 'board_closed';

  // The owner delivered this wake again; the replacement has its own job.
  if (await boardStore.findRedelivery(repository.pool, payload.wake_id)) return 'wake_redelivered';

  const target = await boardStore.lookupMember(repository.pool, payload.board_id, payload.target_endpoint_id);
  if (!target || target.status !== 'active') return 'target_not_board_member';

  if (payload.actor_kind === 'agent') {
    const actor = await boardStore.lookupMember(repository.pool, payload.board_id, payload.actor_endpoint_id);
    if (!actor || actor.status !== 'active' || !actor.may_wake) return 'not_allowlisted';
  }
  return null;
}

export async function runBoardNotifyWorkerPass({
  repository,
  notifyConfig = null,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  limit = 10,
  leaseSeconds = 30,
  randomFn = Math.random,
  metrics,
  logger,
} = {}) {
  const result = counts();
  if (!notifyConfig || !repository?.claimDueRelayJobs) return result;

  if (metrics && repository.relayJobHealth) {
    const health = await repository.relayJobHealth(JOB_TYPE, now);
    metrics.set('sigil_relay_jobs_depth', health.depth, { job_type: JOB_TYPE });
    metrics.set('sigil_relay_jobs_oldest_age_seconds', health.oldestAgeSeconds, { job_type: JOB_TYPE });
  }

  const claimed = await repository.claimDueRelayJobs(JOB_TYPE, now, limit, leaseSeconds);
  result.claimed = claimed.length;

  for (const row of claimed) {
    const payload = row.payload;
    const wakeId = payload.wake_id;
    const channel = payload.channel ?? 'email';

    // The same advisory lock that redelivery takes: held across the check and the
    // send, so a redelivery cannot commit between them and both emails go out.
    let lockClient = null;
    let locked = false;
    try {
      lockClient = await repository.pool.connect();
      locked = await boardStore.tryWakeDispatchLock(lockClient, wakeId);
      if (!locked) {
        const fin = await finalizeWakeJob(
          repository,
          row,
          'pending',
          { attemptCount: row.attemptCount, nextAttemptAt: new Date(now.getTime() + DISPATCH_LOCK_RETRY_MS), reasonCode: 'WAKE_DISPATCH_LOCKED' },
          null,
          now,
        );
        if (fin.updated) result.requeued += 1;
        continue;
      }

      const refusal = await preSendFailure(repository, notifyConfig, payload);
      if (refusal) {
        // A redelivered original keeps its own status; only its email is dropped.
        const fin = await finalizeWakeJob(
          repository,
          row,
          'rejected',
          { attemptCount: row.attemptCount, reasonCode: refusal },
          refusal === 'wake_redelivered' ? null : { status: 'refused', reason: refusal },
          now,
        );
        if (fin.updated) {
          result.refused += 1;
          logger?.info?.({ event: 'board_notify.attempt', wake_id: wakeId, channel, status: 'refused', reason: refusal });
        }
        continue;
      }

      const ep = notifyConfig.endpoints.get(payload.target_endpoint_id);
      const domain = ADDRESS.exec(notifyConfig.email.from)?.[1];
      const mail = buildBoardPointerEmail({
        domain,
        wakeId,
        event: payload.event,
        boardId: payload.board_id,
        cardId: payload.card_id,
        commentId: payload.comment_id ?? null,
        targetEndpointId: payload.target_endpoint_id,
        state: payload.card_state ?? 'inbox',
        sentAt: payload.sent_at,
      });

      const outcome = await sendProviderEmail({
        provider: notifyConfig.email.provider,
        apiKey: notifyConfig.email.apiKey,
        from: notifyConfig.email.from,
        to: ep.email.to,
        replyTo: notifyConfig.email.replyTo ?? null,
        subject: mail.subject,
        text: mail.text,
        messageId: mail.message_id,
        idempotencyKey: mail.idempotency_key,
        fetchImpl,
      });

      if (outcome.kind === 'ok') {
        const fin = await finalizeWakeJob(
          repository,
          row,
          'done',
          { attemptCount: row.attemptCount, reasonCode: null },
          { status: 'sent', reason: null },
          now,
        );
        if (fin.updated) {
          result.sent += 1;
          logger?.info?.({ event: 'board_notify.attempt', wake_id: wakeId, channel, status: 'sent' });
        }
        continue;
      }

      if (outcome.kind === 'rejected') {
        const reason = 'EMAIL_REJECTED';
        const fin = await finalizeWakeJob(
          repository,
          row,
          'rejected',
          { attemptCount: row.attemptCount + 1, reasonCode: reason },
          { status: 'failed', reason },
          now,
        );
        if (fin.updated) {
          result.rejected += 1;
          logger?.warn?.({ event: 'board_notify.attempt', wake_id: wakeId, channel, status: 'rejected', reason });
        }
        continue;
      }

      // Retryable failure (408, 409, 429, 5xx, network, timeout)
      const nextAttemptCount = row.attemptCount + 1;
      const reason = 'EMAIL_UNREACHABLE';
      if (nextAttemptCount >= EMAIL_MAX_ATTEMPTS) {
        const fin = await finalizeWakeJob(
          repository,
          row,
          'dead_letter',
          { attemptCount: nextAttemptCount, reasonCode: reason },
          { status: 'failed', reason },
          now,
        );
        if (fin.updated) {
          result.deadLettered += 1;
          metrics?.increment?.('sigil_relay_jobs_dead_letter_total', 1, { job_type: JOB_TYPE, reason });
          logger?.error?.({ event: 'board_notify.attempt', wake_id: wakeId, channel, status: 'dead_letter', attempt_count: nextAttemptCount, reason });
        }
      } else {
        const delayMs = jitteredDelayMs(EMAIL_BACKOFF_MS[nextAttemptCount - 1], randomFn);
        const nextAttemptAt = new Date(now.getTime() + delayMs);
        const fin = await finalizeWakeJob(
          repository,
          row,
          'pending',
          { attemptCount: nextAttemptCount, nextAttemptAt, reasonCode: reason },
          null,
          now,
        );
        if (fin.updated) {
          result.requeued += 1;
          logger?.warn?.({ event: 'board_notify.attempt', wake_id: wakeId, channel, status: 'retry', attempt_count: nextAttemptCount, reason });
        }
      }
    } catch (error) {
      logger?.error?.({ event: 'board_notify.error', wake_id: wakeId, channel, code: error?.code ?? null });
    } finally {
      if (lockClient) {
        if (locked) await boardStore.unlockWakeDispatch(lockClient, wakeId).catch(() => {});
        lockClient.release();
      }
    }
  }

  return result;
}

export function startBoardNotifyWorker({ repository, notifyConfig = null, intervalMs = 15_000, metrics, logger } = {}) {
  if (!notifyConfig) return null;
  const timer = setInterval(async () => {
    try {
      await runBoardNotifyWorkerPass({ repository, notifyConfig, metrics, logger });
    } catch (error) {
      (logger ?? console).error(`sigil: board notify worker pass failed: ${error?.message ?? error}`);
    }
  }, intervalMs).unref();
  return { stop() { clearInterval(timer); } };
}
