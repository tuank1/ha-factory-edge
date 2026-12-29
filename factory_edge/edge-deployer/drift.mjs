// Drift manifest: path to sha256 for managed files only. Output never carries contents.
import { createHash } from 'node:crypto';

function matches(path, pattern) {
  if (pattern.endsWith('/')) return path.startsWith(pattern);
  const star = pattern.indexOf('*');
  if (star === -1) return path === pattern;
  // `dir/*.ext`: a file directly inside dir.
  const dir = pattern.slice(0, star);
  const ext = pattern.slice(star + 1);
  if (!path.startsWith(dir) || !path.endsWith(ext)) return false;
  const middle = path.slice(dir.length, path.length - ext.length);
  return middle.length > 0 && !middle.includes('/');
}

export function isManaged(path, settings) {
  if (typeof path !== 'string') return false;
  const any = (list) => (list ?? []).some((p) => matches(path, p));
  return any(settings.managed_paths) && !any(settings.deny_paths);
}

// Managed through a folder or wildcard entry, not only by an exact file name.
export function isFolderManaged(path, settings) {
  if (!isManaged(path, settings)) return false;
  return (settings.managed_paths ?? []).some((p) => (p.endsWith('/') || p.includes('*')) && matches(path, p));
}

const sha256 = (contents) => createHash('sha256').update(contents).digest('hex');

export function buildManifest({ files, settings }) {
  const out = {};
  for (const path of Object.keys(files).sort()) {
    if (isManaged(path, settings)) out[path] = sha256(files[path]);
  }
  return out;
}

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function diffManifest(stored, live) {
  const changed = [];
  const missing = [];
  for (const path of Object.keys(stored)) {
    if (!Object.hasOwn(live, path)) missing.push(path);
    else if (live[path] !== stored[path]) changed.push(path);
  }
  return { changed: changed.sort(byString), missing: missing.sort(byString), added: [] };
}

// True when every drifted file is present live and already equals the target, so a deploy would not overwrite a
// hand edit. state/ and system/ never count: their appliers can report equal text while live differs.
export function driftMatchesTarget({ diff, live, target }) {
  if (diff.missing.length > 0) return false;
  return diff.changed.every(
    (p) => !p.startsWith('state/') && !p.startsWith('system/') && Object.hasOwn(target, p) && live[p] === target[p],
  );
}
