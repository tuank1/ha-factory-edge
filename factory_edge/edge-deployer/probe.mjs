// Reads the result a health probe returned. Anything not clearly well-formed is unreadable.

const NAME = /^[a-z0-9_.-]{1,300}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every((k) => keys.includes(k));

export function readProbe(result, { since }) {
  if (!isObject(result) || !onlyKeys(result, ['ok', 'checks', 'at'])) return 'unreadable';
  if (typeof result.ok !== 'boolean' || !Array.isArray(result.checks) || result.checks.length === 0) {
    return 'unreadable';
  }
  for (const c of result.checks) {
    if (!isObject(c) || !onlyKeys(c, ['name', 'ok'])) return 'unreadable';
    if (typeof c.name !== 'string' || !NAME.test(c.name) || typeof c.ok !== 'boolean') return 'unreadable';
  }
  const at = typeof result.at === 'string' ? Date.parse(result.at) : NaN;
  const floor = since instanceof Date ? since.getTime() : since;
  if (Number.isNaN(at) || typeof floor !== 'number' || Number.isNaN(floor) || at < floor) return 'unreadable';
  return result.ok === true && result.checks.every((c) => c.ok) ? 'healthy' : 'unhealthy';
}
