import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL, ciGates, ciGatesForFiles } from './ci-changes.mjs';

const WEB = 'packages/sigil-rooms-web/src/App.tsx';
const CORE = 'sigil/relay/v1/room-routes.mjs';
const DB = 'sigil/migrations/0042_x.sql';
const base = 'a'.repeat(40);
const diff = (files) => () => files.join('\n');

test('docs-only changes skip every gated job', () => {
  assert.deepEqual(ciGatesForFiles(['README.md', 'docs/a.txt']), {
    core: false, web: false, relay_jobs: false, formal: false,
  });
});

test('web-only changes run the web job and skip the Linux, Windows and TLC set', () => {
  assert.deepEqual(ciGatesForFiles([WEB, 'docs/a.md']), {
    core: false, web: true, relay_jobs: false, formal: false,
  });
});

test('core and db changes run core without forcing web', () => {
  assert.deepEqual(ciGatesForFiles([CORE]), {
    core: true, web: false, relay_jobs: true, formal: false,
  });
  assert.deepEqual(ciGatesForFiles([DB]), {
    core: true, web: false, relay_jobs: true, formal: false,
  });
});

test('unrelated core changes skip relay_jobs and formal on PR', () => {
  assert.deepEqual(ciGatesForFiles(['sigil/cli/sigil.mjs']), {
    core: true, web: false, relay_jobs: false, formal: false,
  });
});

// MC_ci_bug.cfg: a filter that keys on "any web file" drops the live Postgres gate.
test('a web plus database change keeps the core jobs (union, not first match)', () => {
  for (const files of [[WEB, DB], [DB, WEB], [WEB, CORE], [WEB, 'some/new/place.bin']]) {
    const gates = ciGatesForFiles(files);
    assert.equal(gates.core, true, files.join(' + '));
    assert.equal(gates.web, true, files.join(' + '));
  }
});

test('workflow and model changes count as core and trigger formal', () => {
  const wf = ciGatesForFiles(['.github/workflows/ci.yml']);
  assert.equal(wf.core, true);
  assert.equal(wf.relay_jobs, true);
  assert.equal(wf.formal, true);

  const tla = ciGatesForFiles(['verify/pre-push-gate/PrePushGate.tla']);
  assert.equal(tla.core, true);
  assert.equal(tla.formal, true);
  assert.equal(tla.relay_jobs, false);
});

test('non-pull-request events run everything', () => {
  assert.deepEqual(ciGates({ event: 'push', base }), ALL);
});

test('an unknown or empty range fails closed to everything', () => {
  assert.deepEqual(ciGates({ event: 'pull_request', base: undefined }), ALL);
  assert.deepEqual(ciGates({ event: 'pull_request', base: '0'.repeat(40) }), ALL);
  assert.deepEqual(ciGates({ event: 'pull_request', base }, { git: () => { throw new Error('no base'); } }), ALL);
  assert.deepEqual(ciGates({ event: 'pull_request', base }, { git: diff([]) }), ALL);
});

test('a pull request diff is classified by its files', () => {
  assert.deepEqual(ciGates({ event: 'pull_request', base }, { git: diff([WEB]) }), {
    core: false, web: true, relay_jobs: false, formal: false,
  });
  assert.deepEqual(ciGates({ event: 'pull_request', base }, { git: diff([WEB, DB]) }), {
    core: true, web: true, relay_jobs: true, formal: false,
  });
});
