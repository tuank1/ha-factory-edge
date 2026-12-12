// Layer 3 declared system state: parse system/ files and diff against live reads. Pure, no I/O.
// Errors name the file and key path, never a value.

const VERSIONS = 'system/versions.yaml';
const HACS = 'system/hacs.yaml';
const BOOTS = ['auto', 'manual'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (file, keyPath, why) => new Error(`${file}: ${keyPath} ${why}`);

function readJson(text, file) {
  try {
    return JSON.parse(text);
  } catch {
    throw bad(file, '(root)', 'is not valid JSON');
  }
}

function str(value, file, keyPath) {
  if (typeof value !== 'string' || value === '') throw bad(file, keyPath, 'must be a non-empty string');
  return value;
}

function parseVersions(text) {
  const out = { core: null, os: null, apps: {} };
  if (text === null || text === undefined) return out;
  const root = readJson(text, VERSIONS);
  if (!isObject(root)) throw bad(VERSIONS, '(root)', 'must be an object');
  if ('core' in root) out.core = str(root.core, VERSIONS, 'core');
  if ('os' in root) out.os = str(root.os, VERSIONS, 'os');
  if ('apps' in root) {
    if (!isObject(root.apps)) throw bad(VERSIONS, 'apps', 'must be an object');
    for (const [slug, entry] of Object.entries(root.apps)) {
      const at = `apps.${slug}`;
      if (!isObject(entry)) throw bad(VERSIONS, at, 'must be an object');
      const app = {};
      if ('version' in entry) app.version = str(entry.version, VERSIONS, `${at}.version`);
      if ('options' in entry) {
        if (!isObject(entry.options)) throw bad(VERSIONS, `${at}.options`, 'must be an object');
        app.options = entry.options;
      }
      if ('boot' in entry) {
        if (!BOOTS.includes(entry.boot)) throw bad(VERSIONS, `${at}.boot`, 'must be auto or manual');
        app.boot = entry.boot;
      }
      out.apps[slug] = app;
    }
  }
  return out;
}

function parseHacs(text) {
  if (text === null || text === undefined) return {};
  const root = readJson(text, HACS);
  if (!isObject(root)) throw bad(HACS, '(root)', 'must be an object');
  if (!('components' in root)) return {};
  if (!isObject(root.components)) throw bad(HACS, 'components', 'must be an object');
  const out = {};
  for (const [repo, version] of Object.entries(root.components)) {
    out[repo] = str(version, HACS, `components.${repo}`);
  }
  return out;
}

export function parseSystem({ versions = null, hacs = null } = {}) {
  return { ...parseVersions(versions), hacs: parseHacs(hacs) };
}

const stable = (v) => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObject(v)) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
};

const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byKindId = (a, b) => byCode(a.kind, b.kind) || byCode(a.id, b.id);
const isDeployer = (slug) => slug === 'factory_edge' || slug.endsWith('_factory_edge');

// Orders two dotted version strings. A missing part is 0. A part is a leading number plus a rest; a part with no rest sorts after one with a rest (0b1 < 0).
const splitPart = (part) => {
  const m = /^(\d*)([\s\S]*)$/.exec(part);
  return { num: m[1] === '' ? 0 : Number(m[1]), rest: m[2] };
};
const compareRest = (a, b) => {
  const [, la, na] = /^(\D*)(\d*)/.exec(a);
  const [, lb, nb] = /^(\D*)(\d*)/.exec(b);
  if (la !== lb) return la < lb ? -1 : 1;
  return Number(na === '' ? 0 : na) - Number(nb === '' ? 0 : nb);
};
export function compareVersions(a, b) {
  const pa = String(a).split('.');
  const pb = String(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = splitPart(pa[i] ?? '0');
    const y = splitPart(pb[i] ?? '0');
    if (x.num !== y.num) return x.num < y.num ? -1 : 1;
    if (x.rest === y.rest) continue;
    if (x.rest === '') return 1;
    if (y.rest === '') return -1;
    const c = compareRest(x.rest, y.rest);
    if (c !== 0) return c;
  }
  return 0;
}

export function diffSystem(declared, live) {
  const plan = {
    core: declared.core != null && declared.core !== live.core ? declared.core : null,
    os: declared.os != null && declared.os !== live.os ? declared.os : null,
    apps: [],
    hacs: [],
    notLive: [],
    refused: [],
  };
  const liveApps = live.apps ?? {};
  for (const [slug, want] of Object.entries(declared.apps ?? {})) {
    if (isDeployer(slug)) {
      plan.refused.push({ kind: 'app', id: slug, reason: 'deployer' });
      continue;
    }
    if (!Object.hasOwn(liveApps, slug)) {
      plan.notLive.push({ kind: 'app', id: slug });
      continue;
    }
    const have = liveApps[slug];
    const entry = { slug };
    if ('version' in want && want.version !== have.version) entry.version = want.version;
    if ('options' in want && stable(want.options) !== stable(have.options ?? {})) entry.options = 'changed';
    if ('boot' in want && want.boot !== have.boot) entry.boot = want.boot;
    if (Object.keys(entry).length > 1) plan.apps.push(entry);
  }
  for (const [repo, version] of Object.entries(declared.hacs ?? {})) {
    if (!live.hacs) {
      plan.refused.push({ kind: 'hacs', id: repo, reason: 'not readable yet' });
    } else if (!Object.hasOwn(live.hacs, repo)) {
      plan.notLive.push({ kind: 'hacs', id: repo });
    } else if (live.hacs[repo] !== version) {
      plan.hacs.push({ repo, version });
    }
  }
  plan.apps.sort((a, b) => byCode(a.slug, b.slug));
  plan.hacs.sort((a, b) => byCode(a.repo, b.repo));
  plan.notLive.sort(byKindId);
  plan.refused.sort(byKindId);
  return plan;
}
