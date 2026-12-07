// Three appliers behind the one applier interface: layer 1 (config files), layer 2 (HA settings from state/ files)
// and layer 3 (declared system state from system/ files).
// Repo paths under system/ go to layer 3, under state/ to layer 2, all others to layer 1. A layer above 1 is not
// called when no path of its prefix is involved. Without a layer 3 part, system/ paths go to layer 1 as before.

const STATE_PREFIX = 'state/';
const SYSTEM_PREFIX = 'system/';

const isState = (path) => typeof path === 'string' && path.startsWith(STATE_PREFIX);

export function makeLayeredApplier({ files: layer1, state: layer2, system: layer3 }) {
  const isSystem = (path) => layer3 !== undefined && typeof path === 'string' && path.startsWith(SYSTEM_PREFIX);

  function split(map) {
    const state = {};
    const system = {};
    const other = {};
    for (const [path, value] of Object.entries(map ?? {})) (isState(path) ? state : isSystem(path) ? system : other)[path] = value;
    return { state, system, other, hasState: Object.keys(state).length > 0, hasSystem: Object.keys(system).length > 0 };
  }

  function splitPaths(paths) {
    const list = Array.isArray(paths) ? paths : [];
    return { state: list.filter(isState), system: list.filter(isSystem), other: list.filter((p) => !isState(p) && !isSystem(p)) };
  }

  // One routed view of a deploy: which files, previous values and removed paths belong to which layer.
  function route(files, previous, removed) {
    const f = split(files);
    const p = split(previous);
    const r = splitPaths(removed);
    return { f, p, r, involved: f.hasState || r.state.length > 0, systemInvolved: f.hasSystem || r.system.length > 0 };
  }

  // Layer 2 runs when a state/ path is involved, unless it can say none of them changed since it last applied.
  async function runsState(f, r, involved) {
    if (!involved) return false;
    if (typeof layer2.unchanged === 'function' && (await layer2.unchanged(f.state, r.state))) return false;
    return true;
  }

  async function snapshot(files, removed, meta) {
    const { f, r, involved: routed, systemInvolved } = route(files, undefined, removed);
    const one = await layer1.snapshot(f.other, r.other);
    const involved = await runsState(f, r, routed);
    const two = involved ? await layer2.snapshot(f.state, r.state) : null;
    if (layer3 === undefined) return { files: one, state: two };
    const three = systemInvolved ? await layer3.snapshot(f.system, r.system, { sha: meta?.sha }) : null;
    return { files: one, state: two, system: three };
  }

  // Layers 3 and 2 first: their checks make no writes, while layer 1's precheck leaves new files live when it passes.
  async function precheck(files, removed) {
    const { f, r, involved: routed, systemInvolved } = route(files, undefined, removed);
    if (systemInvolved) await layer3.precheck(f.system, r.system);
    const involved = await runsState(f, r, routed);
    if (involved) await layer2.precheck(f.state, r.state);
    await layer1.precheck(f.other, r.other);
  }

  // Layers 3 and 2 first, so helpers exist before automations reload.
  async function apply(files, previous, removed) {
    const { f, p, r, involved: routed, systemInvolved } = route(files, previous, removed);
    if (systemInvolved) await layer3.apply(f.system, p.system, r.system);
    const involved = await runsState(f, r, routed);
    if (involved) await layer2.apply(f.state, p.state, r.state);
    await layer1.apply(f.other, p.other, r.other);
  }

  async function restore(point) {
    // A point saved by app 0.1.11 or earlier is the flat layer 1 map itself.
    const legacy = point !== null && typeof point === 'object' && !Array.isArray(point)
      && !Object.hasOwn(point, 'files') && !Object.hasOwn(point, 'state') && !Object.hasOwn(point, 'system');
    if (legacy) {
      await layer1.restore(point);
      return;
    }
    let first = null;
    try {
      await layer1.restore(point.files);
    } catch (err) {
      first = err;
    }
    if (point.state !== null && point.state !== undefined) {
      try {
        await layer2.restore(point.state);
      } catch (err) {
        first ??= err;
      }
    }
    if (layer3 !== undefined && point.system !== null && point.system !== undefined) {
      try {
        await layer3.restore(point.system);
      } catch (err) {
        first ??= err;
      }
    }
    if (first) throw first;
  }

  // The layer that owns system/ paths may widen the start window for a deploy that needs it.
  async function startMinutes(files, settings) {
    const { f } = route(files);
    if (!f.hasSystem) return settings.start_minutes;
    return layer3.startMinutes(f.system, settings);
  }

  async function readLive(paths, declared) {
    const { state, system, other } = splitPaths(paths);
    const result = await layer1.readLive(other);
    if (state.length > 0) Object.assign(result, await layer2.readLive(state, declared));
    if (system.length > 0) Object.assign(result, await layer3.readLive(system, declared));
    return result;
  }

  return { snapshot, precheck, apply, restore, readLive, ...(typeof layer3?.startMinutes === 'function' ? { startMinutes } : {}) };
}
