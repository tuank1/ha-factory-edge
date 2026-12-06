// Layer 2 applier: the same five methods as the layer 1 file applier, for HA settings.
// Update only: nothing is created or deleted. A removed state file is only dropped from management.
// Logs and errors name paths, kinds and ids, never a declared or live value.
import { parseStateFiles, changedKeys, sameValue } from './state-spec.mjs';

const STATE_PREFIX = 'state/';

const isStatePath = (path) => typeof path === 'string' && path.startsWith(STATE_PREFIX);
const byKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// What a point needs to write a key back.
const describe = ({ key, kind, id, field }) => ({ key, kind, id, field });

// Canonical JSON value: object keys sorted at every depth, undefined left out.
function canonical(value) {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : canonical(v)));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) if (value[k] !== undefined) out[k] = canonical(value[k]);
    return out;
  }
  return value;
}

export function makeStateApplier({ kinds, fs, recordFile, log = () => {} }) {
  function onlyState(files) {
    const out = {};
    for (const path of Object.keys(files || {})) {
      if (isStatePath(path)) out[path] = files[path];
      else log('state applier ignores a path outside state/: ' + path);
    }
    return out;
  }

  function parse(files) {
    const parsed = parseStateFiles(files);
    if (!parsed.ok) {
      for (const e of parsed.errors) log('state check: ' + e);
      throw new Error('state check failed');
    }
    return parsed.keys;
  }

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
      throw new Error('state record unreadable: ' + recordFile);
    }
    return record !== null && typeof record === 'object' && !Array.isArray(record) ? record : {};
  }

  async function writeRecord(record) {
    const tmp = recordFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(record));
    await fs.rename(tmp, recordFile);
  }

  async function snapshot(files) {
    const keys = parse(onlyState(files));
    const live = await kinds.readLive(keys);
    const values = {};
    for (const k of keys) if (live[k.key] !== undefined) values[k.key] = live[k.key];
    log('state snapshot of ' + keys.length + ' keys');
    return { keys: keys.map(describe), live: values, record: await readRecord() };
  }

  async function precheck(files) {
    const keys = parse(onlyState(files));
    // A live helper always has a name and a live dashboard a title; the lovelace dashboard has a config.
    const probes = new Map();
    for (const k of keys) {
      if (k.kind === 'energy') continue;
      const id = k.kind + ' ' + k.id;
      if (probes.has(id)) continue;
      const field = k.kind === 'helper' ? 'name' : k.id === 'lovelace' ? 'config' : 'title';
      probes.set(id, { key: k.key + '#probe', kind: k.kind, id: k.id, field });
    }
    if (probes.size > 0) {
      const live = await kinds.readLive([...probes.values()]);
      for (const [id, probe] of probes) {
        if (live[probe.key] === undefined) throw new Error('not live: ' + id);
      }
    }
    log('state precheck passed for ' + keys.length + ' keys');
  }

  // previous is accepted but not trusted: the live read decides what changed.
  async function apply(files, previous, removed) {
    const stateFiles = onlyState(files);
    const keys = parse(stateFiles);
    const live = await kinds.readLive(keys);
    const changed = changedKeys(keys, live);
    await kinds.write(changed);
    const record = await readRecord();
    Object.assign(record, stateFiles);
    for (const path of removed || []) {
      if (isStatePath(path)) delete record[path];
      else log('state applier ignores a path outside state/: ' + path);
    }
    await writeRecord(record);
    log('state apply wrote ' + changed.length + ' of ' + keys.length + ' keys');
  }

  async function restore(point) {
    const keys = point.keys.filter((k) => Object.hasOwn(point.live, k.key));
    const current = await kinds.readLive(keys);
    const back = keys
      .filter((k) => !sameValue(current[k.key], point.live[k.key]))
      .map((k) => ({ ...k, value: point.live[k.key] }));
    await kinds.write(back);
    await writeRecord(point.record);
    log('state restore wrote ' + back.length + ' keys');
  }

  async function readLive(paths, declared) {
    const record = await readRecord();
    const result = {};
    for (const path of paths) {
      if (!isStatePath(path)) {
        log('state applier ignores a path outside state/: ' + path);
        continue;
      }
      const text = Object.hasOwn(record, path) ? record[path] : declared?.[path];
      if (typeof text !== 'string') continue;
      const parsed = parseStateFiles({ [path]: text });
      if (!parsed.ok) {
        result[path] = JSON.stringify({ unreadable: true });
        continue;
      }
      const live = await kinds.readLive(parsed.keys);
      if (changedKeys(parsed.keys, live).length === 0) {
        result[path] = text;
      } else {
        const values = {};
        for (const k of [...parsed.keys].sort((a, b) => byKey(a.key, b.key))) values[k.key] = live[k.key];
        result[path] = JSON.stringify(canonical(values));
      }
    }
    return result;
  }

  return { snapshot, precheck, apply, restore, readLive };
}
