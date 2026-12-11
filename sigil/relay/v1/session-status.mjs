// Pure session-layer status builder shared across PostgresRepository and MemoryRepository.

function iso(value) {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function cmpAsc(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toBigIntSeq(value) {
  if (value == null) return null;
  return typeof value === 'bigint' ? value : BigInt(value);
}

function toJsonSeq(value) {
  if (value == null) return null;
  const big = toBigIntSeq(value);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= 0n ? Number(big) : big.toString();
}

function subtractIntervals(intervals, exclusions) {
  let remaining = intervals;
  for (const [exStart, exEnd] of exclusions) {
    if (exEnd < exStart) continue;
    const next = [];
    for (const [start, end] of remaining) {
      if (exEnd < start || exStart > end) {
        next.push([start, end]);
        continue;
      }
      if (start < exStart) next.push([start, exStart - 1n]);
      if (exEnd < end) next.push([exEnd + 1n, end]);
    }
    remaining = next;
    if (remaining.length === 0) break;
  }
  return remaining;
}

function findMissingSequenceRanges(seqs, highWater) {
  if (highWater < 1n) return [];
  const sorted = [...new Set(seqs)].sort(cmpAsc);
  const holes = [];
  let expected = 1n;
  for (const seq of sorted) {
    if (seq < 1n) continue;
    if (seq > expected) holes.push([expected, seq - 1n]);
    if (seq >= expected) expected = seq + 1n;
  }
  if (expected <= highWater) holes.push([expected, highWater]);
  return holes;
}

function sanitizeRelayJob(row) {
  return {
    id: row.id,
    job_type: row.job_type,
    state: row.state,
    kind: row.kind ?? null,
    message_id: row.message_id ?? null,
    idempotency_key: row.idempotency_key ?? null,
    recipient_domain: row.recipient_domain ?? null,
    origin_domain: row.origin_domain ?? null,
    payload: row.payload ?? null,
    attempt_count: Number(row.attempt_count ?? 0),
    next_attempt_at: iso(row.next_attempt_at),
    claimed_at: iso(row.claimed_at),
    last_reason_code: row.last_reason_code ?? null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    completed_at: iso(row.completed_at),
  };
}

/**
 * Assemble the read-only session status view for a single conversation from
 * `stream_sequences`, sequenced `envelopes`, and sanitized `relay_jobs` rows.
 */
export function buildSessionStatus({
  conversationId,
  streamSequences = [],
  envelopeSequences = [],
  relayJobs = [],
} = {}) {
  const senderMap = new Map();

  for (const row of streamSequences) {
    const senderId = row.sender_endpoint_id;
    const nextSeq = toBigIntSeq(row.next_seq);
    const highWater = nextSeq != null && nextSeq > 0n ? nextSeq - 1n : 0n;
    senderMap.set(senderId, {
      sender_endpoint_id: senderId,
      highWater,
      updated_at: iso(row.updated_at),
      fromStreamSequences: row.updated_at != null,
      seqs: [],
    });
  }

  for (const row of envelopeSequences) {
    const senderId = row.sender_endpoint_id;
    const seq = toBigIntSeq(row.stream_seq);
    if (seq == null) continue;
    let entry = senderMap.get(senderId);
    if (!entry) {
      entry = { sender_endpoint_id: senderId, highWater: 0n, updated_at: null, fromStreamSequences: false, seqs: [] };
      senderMap.set(senderId, entry);
    }
    entry.seqs.push(seq);
    if (seq > entry.highWater) entry.highWater = seq;
    if (!entry.fromStreamSequences && row.created_at != null) {
      const createdIso = iso(row.created_at);
      if (entry.updated_at == null || createdIso > entry.updated_at) entry.updated_at = createdIso;
    }
  }

  const senders = [...senderMap.values()]
    .sort((a, b) => cmpAsc(a.sender_endpoint_id, b.sender_endpoint_id))
    .map((entry) => ({
      sender_endpoint_id: entry.sender_endpoint_id,
      high_water: toJsonSeq(entry.highWater),
      updated_at: entry.updated_at,
    }));

  const jobs = relayJobs
    .map(sanitizeRelayJob)
    .sort((a, b) => cmpAsc(a.created_at ?? '', b.created_at ?? '') || cmpAsc(a.id, b.id));

  const resendJobs = jobs.filter((job) => job.job_type === 'resend');

  const outstanding_resend_requests = resendJobs
    .filter((job) => job.state === 'pending' || job.state === 'processing')
    .map((job) => ({
      job_id: job.id,
      state: job.state,
      requester_endpoint_id: job.payload?.requester_endpoint_id ?? null,
      target_sender_endpoint_id: job.payload?.target_sender_endpoint_id ?? null,
      begin_seq: job.payload?.begin_seq ?? null,
      end_seq: job.payload?.end_seq ?? null,
      attempt_count: job.attempt_count,
      next_attempt_at: job.next_attempt_at,
      last_reason_code: job.last_reason_code,
      created_at: job.created_at,
      updated_at: job.updated_at,
    }));

  const gaps = [];
  const coveredBySender = new Map();

  for (const job of resendJobs) {
    const senderId = job.payload?.target_sender_endpoint_id ?? null;
    const beginSeq = toBigIntSeq(job.payload?.begin_seq);
    const endSeq = toBigIntSeq(job.payload?.end_seq);
    if (senderId && beginSeq != null && endSeq != null && endSeq >= beginSeq) {
      const list = coveredBySender.get(senderId) ?? [];
      list.push([beginSeq, endSeq]);
      coveredBySender.set(senderId, list);
    }
    if (job.state !== 'done') {
      gaps.push({
        sender_endpoint_id: senderId,
        requester_endpoint_id: job.payload?.requester_endpoint_id ?? null,
        begin_seq: job.payload?.begin_seq ?? null,
        end_seq: job.payload?.end_seq ?? null,
        source: 'resend_job',
        state: job.state,
        reason: job.last_reason_code ?? null,
        job_id: job.id,
      });
    }
  }

  for (const entry of senderMap.values()) {
    const holes = findMissingSequenceRanges(entry.seqs, entry.highWater);
    const unrequested = subtractIntervals(holes, coveredBySender.get(entry.sender_endpoint_id) ?? []);
    for (const [fromSeq, toSeq] of unrequested) {
      gaps.push({
        sender_endpoint_id: entry.sender_endpoint_id,
        requester_endpoint_id: null,
        begin_seq: toJsonSeq(fromSeq),
        end_seq: toJsonSeq(toSeq),
        source: 'missing_sequence',
        state: 'unrequested',
        reason: null,
        job_id: null,
      });
    }
  }

  gaps.sort((a, b) =>
    cmpAsc(a.sender_endpoint_id ?? '', b.sender_endpoint_id ?? '')
    || cmpAsc(BigInt(a.begin_seq ?? 0), BigInt(b.begin_seq ?? 0))
    || cmpAsc(BigInt(a.end_seq ?? 0), BigInt(b.end_seq ?? 0))
    || cmpAsc(a.job_id ?? '', b.job_id ?? ''));

  return {
    conversation_id: conversationId,
    senders,
    gaps,
    outstanding_resend_requests,
    relay_jobs: jobs,
  };
}
