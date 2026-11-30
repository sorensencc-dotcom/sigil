import { ROW_TRUST_LABEL, type RowTrustException } from './rowTrust';

// One shape per state, so the mark never depends on color alone.
function Shape({ state }: { state: RowTrustException }) {
  switch (state) {
    case 'pinned':
      return <path d="M3 8.5 L6.5 12 L13 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />;
    case 'failed':
      return <path d="M4 4 L12 12 M12 4 L4 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />;
    case 'held':
      return <path d="M5.5 3.5 V12.5 M10.5 3.5 V12.5" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" />;
    case 'checking':
      return <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="3 2.2" />;
    case 'unsigned':
      return <path d="M8 2.5 L14 13 H2 Z M8 6.5 V9.5 M8 11.25 V11.3" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" strokeLinecap="round" />;
    case 'unverified':
      return <><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.75" /><path d="M8 5 V8.5 M8 10.75 V10.8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" /></>;
  }
}

export function RowTrustMark({ state }: { state: RowTrustException }) {
  return (
    <span className="row-trust" data-row-trust={state}>
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><Shape state={state} /></svg>
      {ROW_TRUST_LABEL[state]}
    </span>
  );
}
