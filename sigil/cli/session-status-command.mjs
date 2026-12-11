import { parseArgs } from 'node:util';

export const SESSION_STATUS_USAGE = 'usage: sigil session-status <conversation> [--database-url url] [--json]';
const REQUIRE_DATABASE_URL = 'sigil session-status requires --database-url (or SIGIL_DATABASE_URL) -- in-memory relays have no durable session state';

function formatRange(beginSeq, endSeq) {
  if (beginSeq == null && endSeq == null) return '-';
  if (beginSeq != null && endSeq != null && String(beginSeq) === String(endSeq)) return String(beginSeq);
  return `${beginSeq ?? '?'}-${endSeq ?? '?'}`;
}

/**
 * Format a conversation's session status into human-readable operator output.
 */
export function formatSessionStatus(status) {
  const lines = [`Conversation: ${status.conversation_id}`, ''];

  lines.push(`Stream high-water marks (${status.senders.length}):`);
  if (!status.senders.length) {
    lines.push('(none)');
  } else {
    lines.push('sender_endpoint_id\thigh_water\tupdated_at');
    for (const sender of status.senders) {
      lines.push(`${sender.sender_endpoint_id}\t${sender.high_water}\t${sender.updated_at ?? ''}`);
    }
  }
  lines.push('');

  lines.push(`Unrecovered gaps (${status.gaps.length}):`);
  if (!status.gaps.length) {
    lines.push('(none)');
  } else {
    lines.push('sender_endpoint_id\trange\tsource\tstate\trequester_endpoint_id\treason\tjob_id');
    for (const gap of status.gaps) {
      lines.push(`${gap.sender_endpoint_id ?? ''}\t${formatRange(gap.begin_seq, gap.end_seq)}\t${gap.source}\t${gap.state}\t${gap.requester_endpoint_id ?? ''}\t${gap.reason ?? ''}\t${gap.job_id ?? ''}`);
    }
  }
  lines.push('');

  lines.push(`Outstanding resend requests (${status.outstanding_resend_requests.length}):`);
  if (!status.outstanding_resend_requests.length) {
    lines.push('(none)');
  } else {
    lines.push('job_id\tstate\trequester_endpoint_id\ttarget_sender_endpoint_id\trange\tattempt_count\tnext_attempt_at\tlast_reason_code');
    for (const req of status.outstanding_resend_requests) {
      lines.push(`${req.job_id}\t${req.state}\t${req.requester_endpoint_id ?? ''}\t${req.target_sender_endpoint_id ?? ''}\t${formatRange(req.begin_seq, req.end_seq)}\t${req.attempt_count}\t${req.next_attempt_at ?? ''}\t${req.last_reason_code ?? ''}`);
    }
  }
  lines.push('');

  lines.push(`Relay jobs (${status.relay_jobs.length}):`);
  if (!status.relay_jobs.length) {
    lines.push('(none)');
  } else {
    lines.push('id\tjob_type\tstate\tattempt_count\tnext_attempt_at\tlast_reason_code\tcreated_at');
    for (const job of status.relay_jobs) {
      lines.push(`${job.id}\t${job.job_type}\t${job.state}\t${job.attempt_count}\t${job.next_attempt_at ?? ''}\t${job.last_reason_code ?? ''}\t${job.created_at ?? ''}`);
    }
  }

  return lines.join('\n');
}

/**
 * Execute `sigil session-status <conversation> [--database-url url] [--json]`.
 */
export async function cmdSessionStatus(argv, { repository, withRepository, write = console.log } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        'database-url': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: true,
    });
  } catch (error) {
    throw new Error(`${SESSION_STATUS_USAGE} (${error.message})`);
  }

  if (parsed.values.help) {
    write(SESSION_STATUS_USAGE);
    return null;
  }

  const [conversationId, ...extra] = parsed.positionals;
  if (!conversationId || !conversationId.trim() || extra.length > 0) {
    throw new Error(SESSION_STATUS_USAGE);
  }

  let status;
  if (repository) {
    status = await repository.getSessionStatus(conversationId);
  } else if (withRepository) {
    status = await withRepository(parsed, REQUIRE_DATABASE_URL, (repo) => repo.getSessionStatus(conversationId));
  } else {
    const databaseUrl = parsed.values['database-url'] ?? process.env.SIGIL_DATABASE_URL;
    if (!databaseUrl) throw new Error(REQUIRE_DATABASE_URL);
    const { PostgresRepository } = await import('../relay/v1/postgres-repository.mjs');
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: databaseUrl });
    try {
      status = await new PostgresRepository({ pool }).getSessionStatus(conversationId);
    } finally {
      await pool.end();
    }
  }

  if (parsed.values.json) {
    write(JSON.stringify(status, null, 2));
  } else {
    write(formatSessionStatus(status));
  }
  return status;
}
