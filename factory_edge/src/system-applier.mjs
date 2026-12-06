// Layer 3 applier: the same five methods as the other appliers, for declared system state (system/ files).
// This step only proves a no-op: every declared value must already equal live. Any difference is refused.
// Nothing is ever removed. Logs and errors name kinds and ids, never a declared or live value.
import { diffSystem, parseSystem } from './system.mjs';

const SYSTEM_PREFIX = 'system/';
const VERSIONS = 'system/versions.yaml';
const HACS = 'system/hacs.yaml';

const isSystemPath = (path) => typeof path === 'string' && path.startsWith(SYSTEM_PREFIX);
const nonEmpty = (v) => typeof v === 'string' && v !== '';
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byKindId = (a, b) => byCode(a.kind, b.kind) || byCode(a.id, b.id);

export function makeSystemApplier({ supervisor, fs, recordFile, log = () => {} }) {
  function onlySystem(files) {
    const out = {};
    for (const path of Object.keys(files || {})) {
      if (isSystemPath(path)) out[path] = files[path];
      else log('system applier ignores a path outside system/: ' + path);
    }
    return out;
  }

  // The system/ texts last deployed: path to text.
  async function readRecord() {
    let text;
    try {
      text = await fs.readFile(recordFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      throw err;
    }
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      throw new Error('system record unreadable: ' + recordFile);
    }
    return record !== null && typeof record === 'object' && !Array.isArray(record) ? record : {};
  }

  async function writeRecord(record) {
    const tmp = recordFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(record));
    await fs.rename(tmp, recordFile);
  }

  // Nothing to do when every system/ file equals what was last deployed and none is removed.
  async function unchanged(files, removed) {
    if ((removed || []).some(isSystemPath)) return false;
    const record = await readRecord();
    return Object.entries(files).every(([path, text]) => Object.hasOwn(record, path) && record[path] === text);
  }

  const fail = (lines, message) => {
    for (const line of lines) log(line);
    throw new Error(message);
  };

  // Reads only what is declared. Returns the live view and the entries whose reply was incomplete.
  async function readLive(declared) {
    const live = { core: undefined, os: undefined, apps: {} };
    const incomplete = [];
    if (declared.core != null) {
      live.core = (await supervisor.coreInfo()).version;
      if (!nonEmpty(live.core)) incomplete.push({ kind: 'core', id: 'core' });
    }
    if (declared.os != null) {
      live.os = (await supervisor.osInfo()).version;
      if (!nonEmpty(live.os)) incomplete.push({ kind: 'os', id: 'os' });
    }
    const slugs = Object.keys(declared.apps);
    if (slugs.length > 0) {
      const listed = new Set(((await supervisor.appList()).addons ?? []).map((a) => a?.slug));
      for (const slug of slugs) {
        if (!listed.has(slug)) continue;
        const info = await supervisor.appInfo(slug);
        live.apps[slug] = { version: info.version, boot: info.boot, options: info.options };
        if ('version' in declared.apps[slug] && !nonEmpty(info.version)) incomplete.push({ kind: 'app', id: slug });
      }
    }
    return { live, incomplete };
  }

  // Throws unless every declared value equals live. No Supervisor write is made on any path.
  async function check(files) {
    let declared;
    try {
      declared = parseSystem({ versions: files[VERSIONS] ?? null, hacs: files[HACS] ?? null });
    } catch (err) {
      return fail(['system check: ' + err.message], 'system check failed');
    }
    // The deployer never manages itself: diffSystem decides which slugs those are.
    const selves = diffSystem({ apps: declared.apps }, { apps: {} }).refused;
    if (selves.length > 0) {
      return fail(['the deployer never manages itself: ' + selves.map((s) => s.id).join(', ')], 'system check failed');
    }
    // No HACS read exists yet, so any declared HACS entry is refused without one.
    const repos = Object.keys(declared.hacs).sort(byCode);
    if (repos.length > 0) {
      return fail(repos.map((repo) => 'system change not enabled yet: hacs ' + repo), 'system check failed');
    }
    const { live, incomplete } = await readLive(declared);
    if (incomplete.length > 0) {
      return fail(incomplete.sort(byKindId).map((e) => `live read incomplete: ${e.kind} ${e.id}`), 'system check failed');
    }
    const plan = diffSystem(declared, live);
    if (plan.notLive.length > 0) {
      return fail(plan.notLive.map((e) => `not live: ${e.kind} ${e.id}`), 'system check failed');
    }
    const changes = [];
    if (plan.core !== null) changes.push({ kind: 'core', id: 'core' });
    if (plan.os !== null) changes.push({ kind: 'os', id: 'os' });
    for (const a of plan.apps) changes.push({ kind: 'app', id: a.slug });
    if (changes.length > 0) {
      return fail(changes.map((e) => `system change not enabled yet: ${e.kind} ${e.id}`), 'system check failed');
    }
    log('system check passed: nothing to change');
    return undefined;
  }

  async function snapshot() {
    return { record: await readRecord() };
  }

  async function precheck(files, removed) {
    const system = onlySystem(files);
    if (await unchanged(system, removed)) return;
    await check(system);
  }

  async function apply(files, previous, removed) {
    const system = onlySystem(files);
    if (await unchanged(system, removed)) return;
    await check(system);
    const record = await readRecord();
    Object.assign(record, system);
    for (const path of removed || []) if (isSystemPath(path)) delete record[path];
    await writeRecord(record);
  }

  async function restore(point) {
    await writeRecord(point.record);
  }

  // The last deployed text, else the declared one: this layer has no live copy of a file to compare.
  async function readLivePaths(paths, declared) {
    const record = await readRecord();
    const result = {};
    for (const path of paths) {
      if (!isSystemPath(path)) {
        log('system applier ignores a path outside system/: ' + path);
        continue;
      }
      const text = Object.hasOwn(record, path) ? record[path] : declared?.[path];
      if (typeof text === 'string') result[path] = text;
    }
    return result;
  }

  return { snapshot, precheck, apply, restore, readLive: readLivePaths };
}
