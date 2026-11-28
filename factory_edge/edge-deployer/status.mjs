// The one-line Deployment status description and its GitHub state.

const GITHUB_STATE = {
  received: 'queued',
  deploying: 'in_progress',
  deployed: 'success',
  settled: 'success',
  failed: 'failure',
  rolled_back: 'failure',
  rollback_failed: 'error',
  drift: 'error',
  refused: 'error',
};

const MAX_LENGTH = 140;
const PROJECT = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ENV = /^[a-z0-9-]{1,10}$/;
const SHA7 = /^[0-9a-f]{7}$/;

const known = (status) => typeof status === 'string' && Object.hasOwn(GITHUB_STATE, status);

export function githubState(status) {
  if (!known(status)) throw new Error(`unknown status: ${String(status)}`);
  return GITHUB_STATE[status];
}

export function formatStatus({ project, env, sha, status, restored, rule }) {
  if (typeof project !== 'string' || !PROJECT.test(project)) throw new Error('invalid project');
  if (typeof env !== 'string' || !ENV.test(env)) throw new Error('invalid env');
  if (typeof sha !== 'string' || !SHA7.test(sha)) throw new Error('sha must be 7 hex characters');
  githubState(status);
  let text = `factory:1 project=${project} env=${env} sha=${sha} status=${status}`;
  if (restored !== undefined && restored !== null) {
    if (typeof restored !== 'string' || !SHA7.test(restored)) throw new Error('restored must be 7 hex characters');
    text += ` restored=${restored}`;
  }
  if (rule !== undefined && rule !== null) {
    if (!Number.isInteger(rule) || rule < 0) throw new Error('rule must be a whole number');
    text += ` rule=${rule}`;
  }
  if (text.length > MAX_LENGTH) throw new Error('status text too long');
  return text;
}

const LINE =
  /^factory:1 project=([a-z0-9][a-z0-9-]{0,40}) env=([a-z0-9-]{1,10}) sha=([0-9a-f]{7}) status=([a-z_]+)(?: restored=([0-9a-f]{7}))?(?: rule=(0|[1-9][0-9]*))?$/;

export function parseStatus(text) {
  if (typeof text !== 'string' || text.length > MAX_LENGTH) return null;
  const m = LINE.exec(text);
  if (!m || !known(m[4])) return null;
  const out = { project: m[1], env: m[2], sha: m[3], status: m[4] };
  if (m[5] !== undefined) out.restored = m[5];
  if (m[6] !== undefined) {
    const rule = Number(m[6]);
    if (!Number.isSafeInteger(rule)) return null;
    out.rule = rule;
  }
  return out;
}
