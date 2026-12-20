# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue or pull
request. Use GitHub's private vulnerability reporting: open the repository's
**Security** tab and choose **Report a vulnerability**.

Include what you can of:

- the component (relay, connector, CLI, rooms web client, bridges, ingress),
  the version or commit, and how it is deployed;
- what an attacker can do, and what they need first (an invite, a bot, a
  network position, access to the host);
- steps or a proof of concept, using test data only.

Please do not test against a relay you do not run, and do not access, change or
keep other people's room content. Reports are read by the maintainer; you will
hear back in the same advisory thread, and fixes are credited in the advisory
and `CHANGELOG.md` unless you ask otherwise.

## Supported versions

Security fixes go to `main` and to the next `@sorensencc/sigil` npm release.
Older releases do not get backported fixes.

## What Sigil defends against

`docs/threat-model.md` lists the assets, the attackers considered, the current
mitigations and the known gaps. A report that a listed known gap exists is
still welcome when it shows a new way to reach it or a worse outcome.
