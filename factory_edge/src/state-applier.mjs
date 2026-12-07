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
  // state/ paths whose live values differed from the record at the last readLive; memory only.
  const drifted = new Set();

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
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('state record unreadable: ' + recordFile);
    }
    return record;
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
    // A dashboard whose files declare a config must also have one live.
    const probes = new Map();
    const addProbe = (name, k, field) => {
      if (!probes.has(name)) probes.set(name, { key: k.key + '#probe:' + field, kind: k.kind, id: k.id, field, label: k.kind + ' ' + k.id });
    };
    for (const k of keys) {
      if (k.kind === 'energy') continue;
      addProbe(k.kind + ' ' + k.id, k, k.kind === 'helper' ? 'name' : k.id === 'lovelace' ? 'config' : 'title');
      if (k.kind === 'dashboard' && k.id !== 'lovelace' && k.field === 'config') {
        addProbe(k.kind + ' ' + k.id + ' config', k, 'config');
      }
    }
    if (probes.size > 0) {
      const live = await kinds.readLive([...probes.values()]);
      for (const probe of probes.values()) {
        if (live[probe.key] === undefined) throw new Error('not live: ' + probe.label);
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
    const record = await readRecord();
    await kinds.write(changed);
    Object.assign(record, stateFiles);
    for (const path of removed || []) {
      if (isStatePath(path)) delete record[path];
      else log('state applier ignores a path outside state/: ' + path);
    }
    await writeRecord(record);
    for (const path of Object.keys(stateFiles)) drifted.delete(path);
    log('state apply wrote ' + changed.length + ' of ' + keys.length + ' keys');
  }

  async function restore(point) {
    const keys = point.keys.filter((k) => Object.hasOwn(point.live, k.key));
    const unset = point.keys.filter((k) => !Object.hasOwn(point.live, k.key));
    const current = await kinds.readLive(keys);
    let seen = {};
    if (unset.length > 0) {
      try {
        seen = await kinds.readLive(unset);
      } catch {
        log('state restore could not check fields it cannot unset');
      }
    }
    // Layer 2 only updates, so a field that was absent at snapshot cannot be unset; say so, never the value.
    for (const k of unset) {
      if (seen[k.key] !== undefined) log('state restore cannot unset ' + k.kind + ' ' + k.id + ' ' + k.field);
    }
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
      let live;
      try {
        live = await kinds.readLive(parsed.keys);
      } catch (err) {
        // Pre-deploy read only: a no-answer error for a file unchanged since its last apply is not drift.
        const noAnswer = (err?.code === 'timeout' || err?.code === 'closed') && err?.fromHa !== true;
        if (!noAnswer || declared === null || typeof declared !== 'object') throw err;
        if (!Object.hasOwn(record, path) || declared[path] !== record[path]) throw err;
        log('state drift read had no answer, unchanged since last apply: ' + path);
        result[path] = text;
        continue;
      }
      if (changedKeys(parsed.keys, live).length === 0) {
        drifted.delete(path);
        result[path] = text;
      } else {
        drifted.add(path);
        const values = {};
        for (const k of [...parsed.keys].sort((a, b) => byKey(a.key, b.key))) values[k.key] = live[k.key];
        result[path] = JSON.stringify(canonical(values));
      }
    }
    return result;
  }

  // True when no state/ file was added, changed or removed since it last applied: the same rule as layer 3.
  // Reads the record only, never the websocket. A path whose live value drifted counts as changed.
  async function unchanged(files, removed) {
    const record = await readRecord();
    if ((removed || []).some(isStatePath)) return false;
    for (const path of Object.keys(files || {})) {
      if (!isStatePath(path)) continue;
      if (drifted.has(path)) return false;
      if (!Object.hasOwn(record, path) || record[path] !== files[path]) return false;
    }
    return true;
  }

  return { snapshot, precheck, apply, restore, readLive, unchanged };
}
