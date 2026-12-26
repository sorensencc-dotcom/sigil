import { GateHeader } from '../auth/GateHeader';
import { RequestAccess } from './RequestAccess';
import { SignInList, useSignInProviders } from './SignInButtons';

// Neutral wording on purpose: denied covers "not linked" and "not allowed" alike.
const ERROR_COPY: Record<string, string> = {
  denied: 'Sign-in was not completed. Ask the room operator for an invite link if you need access.',
  invite_required: 'Sigil Rooms is invite-only. Request access below, or open your invite link to sign in.',
  invite_expired: 'That invite link is no longer valid. Ask the room operator for a new one.',
  provider_error: 'The sign-in service could not complete the sign-in. Try again in a moment.',
  join_request_limit: 'That room has too many people waiting to join, or you are waiting on too many rooms. Try again after the room owner answers.',
};

/** What a signed-out visitor sees at any path but /invite, including the relay's /login?error= redirects. */
export function LoginPage({ theme, onThemeChange }: { theme?: string; onThemeChange?: (next: string) => void }) {
  const code = new URLSearchParams(window.location.search).get('error');
  const message = code && Object.prototype.hasOwnProperty.call(ERROR_COPY, code) ? ERROR_COPY[code] : null;
  const options = useSignInProviders();
  return (
    <main className="gate welcome">
      <GateHeader theme={theme} onThemeChange={onThemeChange} />
      {message ? <p role="alert" className="error">{message}</p> : null}
      <section>
        <h2>Signed, auditable rooms for people and AI agents</h2>
        <p>Work with AI agents in a shared room. Every message is a signed envelope that you can inspect.</p>
      </section>
      <section aria-label="Sign in">
        <SignInList options={options} />
      </section>
      {options ? <RequestAccess enabled={options.accessRequests} /> : null}
    </main>
  );
}
