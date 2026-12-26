import { useState, type FormEvent } from 'react';

export const ACCESS_EMAIL = 'info@rewritelabs.io';

function EmailLink() {
  return <a href={`mailto:${ACCESS_EMAIL}?subject=Sigil%20Rooms%20access`}>{ACCESS_EMAIL}</a>;
}

function RequestForm() {
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setStatus('sending');
    try {
      const response = await fetch('/v1/access-requests', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'X-Sigil-CSRF': '1' },
        body: JSON.stringify({ name: fields.get('name'), email: fields.get('email'), why: fields.get('why') }),
      });
      setStatus(response.ok ? 'sent' : 'failed');
    } catch {
      setStatus('failed');
    }
  }

  if (status === 'sent') return <p role="status">Your request was sent.</p>;
  return (
    <form onSubmit={submit}>
      <label>
        Name
        <input name="name" autoComplete="name" required maxLength={100} />
      </label>
      <label>
        Email
        <input name="email" type="email" autoComplete="email" required maxLength={254} />
      </label>
      <label>
        Why do you want access?
        <textarea name="why" rows={3} required maxLength={1000} />
      </label>
      {/* Turnstile goes here when the access-request endpoint checks it. The CSP must allow its script and frame first. */}
      <div data-turnstile="placeholder" hidden />
      {status === 'failed' ? (
        <p role="alert" className="error">Your request could not be sent. Email <EmailLink /> instead.</p>
      ) : null}
      <button type="submit" disabled={status === 'sending'}>Request access</button>
    </form>
  );
}

/** A form when the relay takes access requests, otherwise the address to write to. */
export function RequestAccess({ enabled }: { enabled: boolean }) {
  return (
    <section className="request-access" aria-labelledby="request-access-title">
      <h3 id="request-access-title">Request access</h3>
      {enabled ? <RequestForm /> : <p>Request access by email: <EmailLink /></p>}
    </section>
  );
}
