// Host settings for the edge deployer. Pure: validate, never clamp.

const REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PROJECT = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ENV = /^[a-z0-9-]{1,10}$/;

const DEFAULTS = {
  watch_minutes: 10,
  poll_seconds: 90,
  probe_seconds: 60,
  start_minutes: 10,
  unreadable_limit: 3,
};

const isWhole = (n) => typeof n === 'number' && Number.isInteger(n);

/** A repo-relative path or simple pattern: `a/b.yaml`, `dir/`, or `dir/*.ext` (`*.ext` at the root). */
export function isValidPathPattern(p) {
  if (typeof p !== 'string' || p === '' || p.startsWith('/') || p.includes('\\')) return false;
  const parts = p.split('/');
  const last = parts.length - 1;
  if (parts.some((seg, i) => seg === '..' || seg === '.' || (seg === '' && i !== last))) return false;
  if (!p.includes('*')) return true;
  const base = parts[last];
  return /^\*\.[A-Za-z0-9_-]+$/.test(base) && p.indexOf('*') === p.length - base.length;
}

function checkPaths(name, list, errors, { required }) {
  if (!Array.isArray(list)) {
    errors.push(`${name} must be a list of paths`);
    return;
  }
  if (required && list.length === 0) errors.push(`${name} must not be empty`);
  for (const p of list) {
    if (!isValidPathPattern(p)) errors.push(`${name} has an invalid path: ${JSON.stringify(p)}`);
  }
}

export function validateSettings(s) {
  const errors = [];
  if (s === null || typeof s !== 'object' || Array.isArray(s)) return ['settings must be an object'];

  let repoName = null;
  if (typeof s.repo !== 'string' || !REPO.test(s.repo)) errors.push('repo must be owner/name');
  else repoName = s.repo.split('/')[1];

  if (typeof s.project !== 'string' || !PROJECT.test(s.project)) {
    errors.push('project must match ^[a-z0-9][a-z0-9-]{0,40}$');
  } else if (repoName !== null && s.project !== repoName.toLowerCase()) {
    errors.push('project must equal the repo name in lower case');
  }

  if (typeof s.env !== 'string' || !ENV.test(s.env)) errors.push('env must match ^[a-z0-9-]{1,10}$');

  let watchOk = true;
  if (
    s.watch_minutes !== undefined &&
    !(isWhole(s.watch_minutes) && s.watch_minutes >= 5 && s.watch_minutes <= 60)
  ) {
    errors.push('watch_minutes must be a whole number from 5 to 60');
    watchOk = false;
  }
  if (!isWhole(s.signal_minutes) || s.signal_minutes < 1) {
    errors.push('signal_minutes must be a whole number of at least 1');
  } else if (watchOk) {
    const watch = s.watch_minutes ?? DEFAULTS.watch_minutes;
    if (watch < s.signal_minutes) errors.push('watch_minutes must not be less than signal_minutes');
  }

  if (
    s.poll_seconds !== undefined &&
    !(isWhole(s.poll_seconds) && s.poll_seconds >= 60 && s.poll_seconds <= 120)
  ) {
    errors.push('poll_seconds must be a whole number from 60 to 120');
  }
  for (const key of ['probe_seconds', 'start_minutes', 'unreadable_limit']) {
    if (s[key] !== undefined && !(isWhole(s[key]) && s[key] >= 1)) {
      errors.push(`${key} must be a whole number of at least 1`);
    }
  }

  checkPaths('managed_paths', s.managed_paths, errors, { required: true });
  if (s.deny_paths !== undefined) checkPaths('deny_paths', s.deny_paths, errors, { required: false });

  if (s.deadman_url !== undefined && !(typeof s.deadman_url === 'string' && s.deadman_url.startsWith('https://'))) {
    errors.push('deadman_url must start with https://');
  }
  return errors;
}

export function withDefaults(s) {
  const out = { ...s };
  for (const [k, v] of Object.entries(DEFAULTS)) if (out[k] === undefined) out[k] = v;
  if (out.deny_paths === undefined) out.deny_paths = [];
  return out;
}
