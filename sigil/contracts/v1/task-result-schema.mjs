// Pure body-shape validation for message_type: 'task.result', per design §5.
const VALID_STATUSES = new Set(['accepted', 'in_progress', 'completed', 'blocked', 'rejected', 'expired']);
const SHA_RE = /^[0-9a-f]{7,64}$/i;

function fail(field, reason) {
  throw Object.assign(new Error(`Invalid task.result body: ${reason}`), { code: 'INVALID_ENVELOPE', details: { field, reason } });
}

export function validateTaskResultBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('body', 'must be an object');
  if (typeof body.task_id !== 'string' || !body.task_id) fail('task_id', 'required non-empty string');
  if (typeof body.status !== 'string' || !VALID_STATUSES.has(body.status)) fail('status', `must be one of ${[...VALID_STATUSES].join(' | ')}`);
  if (typeof body.summary !== 'string' || !body.summary) fail('summary', 'required non-empty string');
  if ('findings' in body && !Array.isArray(body.findings)) fail('findings', 'must be an array');
  if ('artifacts' in body) {
    if (!Array.isArray(body.artifacts)) fail('artifacts', 'must be an array');
    for (const artifact of body.artifacts) {
      if (artifact && typeof artifact === 'object' && artifact.kind === 'git_branch') {
        if (typeof artifact.branch !== 'string' || !artifact.branch.trim()) {
          fail('artifacts.branch', 'git_branch artifact requires a non-empty branch');
        }
        if (typeof artifact.head_sha !== 'string' || !SHA_RE.test(artifact.head_sha)) {
          fail('artifacts.head_sha', 'git_branch artifact requires a valid hex head_sha');
        }
        if ('base_branch' in artifact && artifact.base_branch !== undefined && (typeof artifact.base_branch !== 'string' || !artifact.base_branch.trim())) {
          fail('artifacts.base_branch', 'must be a non-empty string');
        }
      }
    }
  }
  if ('verification' in body && !Array.isArray(body.verification)) fail('verification', 'must be an array');
}

export function extractGitBranchArtifacts(body) {
  if (!body || !Array.isArray(body.artifacts)) return [];
  return body.artifacts.filter(
    (a) => a && typeof a === 'object' && a.kind === 'git_branch' && typeof a.branch === 'string' && typeof a.head_sha === 'string',
  );
}
