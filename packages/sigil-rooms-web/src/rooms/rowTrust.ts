import type { HistoryItem } from '../api/types';
import type { VerifyResult } from '../verify/verifyRow';

// Trust marks by exception (#266). An ordinary row, one the relay accepted with an Ed25519
// signature and that no check here has flagged, carries no mark. Every other state gets an icon
// and a text label. The rule fails closed: a row earns "no mark" only by positively qualifying,
// so an unsigned or uncheckable row never reads as attested.

export type RowTrustException = 'failed' | 'held' | 'pinned' | 'checking' | 'unsigned' | 'unverified';

export interface RowTrustInput {
  // The latest browser check of this row, or undefined when none ran. Checks run when someone
  // opens the envelope inspector; the timeline starts none of its own.
  verify?: VerifyResult | null;
  checking?: boolean;
  // A pending approval holds this message.
  held?: boolean;
}

export const ROW_TRUST_LABEL: Record<RowTrustException, string> = {
  failed: 'Signature failed',
  held: 'Held for approval',
  pinned: 'Verified with pinned key',
  checking: 'Checking signature',
  unsigned: 'Unsigned',
  unverified: 'Not verifiable',
};

function signedForRelay(item: HistoryItem): 'signed' | 'unsigned' | 'unverified' {
  const signature = item.envelope.signature;
  if (!signature || (!signature.value && !signature.algorithm && !signature.key_id)) return 'unsigned';
  if (signature.algorithm?.toLowerCase() !== 'ed25519' || !signature.value || !signature.key_id) return 'unverified';
  // Without the signed bytes no one can check the signature, so the row cannot qualify as
  // ordinary (#349 review). verifyRow says the same once someone opens the inspector.
  if (item.canonical_bytes === null) return 'unverified';
  return 'signed';
}

export function rowTrust(item: HistoryItem, { verify, checking = false, held = false }: RowTrustInput = {}): RowTrustException | null {
  if (verify?.state === 'failed') return 'failed';
  if (held) return 'held';
  if (verify?.state === 'pinned') return 'pinned';
  if (checking) return 'checking';
  const signed = signedForRelay(item);
  if (signed !== 'signed') return signed;
  if (verify?.state === 'unsupported' || verify?.state === 'unverifiable') return 'unverified';
  return null;
}

// True when a row's mark must keep its agent exchange unfolded. Failed and held rows already
// flag their stretch on their own; a check in flight is passing, so it does not unfold one.
export function hasFoldBlockingMark(item: HistoryItem | undefined, trustOf: (item: HistoryItem) => RowTrustException | null): boolean {
  if (!item) return false;
  const trust = trustOf(item);
  return trust === 'unsigned' || trust === 'unverified' || trust === 'pinned';
}
