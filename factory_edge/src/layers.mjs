// Two appliers behind the one applier interface: layer 1 (config files) and layer 2 (HA settings from state/ files).
// Repo paths under state/ go to layer 2, all others to layer 1. Layer 2 is not called when no state/ path is involved.

const STATE_PREFIX = 'state/';

const isState = (path) => typeof path === 'string' && path.startsWith(STATE_PREFIX);

function split(map) {
  const state = {};
  const other = {};
  for (const [path, value] of Object.entries(map ?? {})) (isState(path) ? state : other)[path] = value;
  return { state, other, hasState: Object.keys(state).length > 0 };
}

function splitPaths(paths) {
  const list = Array.isArray(paths) ? paths : [];
  return { state: list.filter(isState), other: list.filter((p) => !isState(p)) };
}

export function makeLayeredApplier({ files: layer1, state: layer2 }) {
  // One routed view of a deploy: which files, previous values and removed paths belong to which layer.
  function route(files, previous, removed) {
    const f = split(files);
    const p = split(previous);
    const r = splitPaths(removed);
    return { f, p, r, involved: f.hasState || r.state.length > 0 };
  }

  async function snapshot(files, removed) {
    const { f, r, involved } = route(files, undefined, removed);
    const one = await layer1.snapshot(f.other, r.other);
    const two = involved ? await layer2.snapshot(f.state, r.state) : null;
    return { files: one, state: two };
  }

  // Layer 2 first: its check makes no writes, while layer 1's precheck leaves new files live when it passes.
  async function precheck(files, removed) {
    const { f, r, involved } = route(files, undefined, removed);
    if (involved) await layer2.precheck(f.state, r.state);
    await layer1.precheck(f.other, r.other);
  }

  // Layer 2 first, so helpers exist before automations reload.
  async function apply(files, previous, removed) {
    const { f, p, r, involved } = route(files, previous, removed);
    if (involved) await layer2.apply(f.state, p.state, r.state);
    await layer1.apply(f.other, p.other, r.other);
  }

  async function restore(point) {
    // A point saved by app 0.1.11 or earlier is the flat layer 1 map itself.
    const legacy = point !== null && typeof point === 'object' && !Array.isArray(point)
      && !Object.hasOwn(point, 'files') && !Object.hasOwn(point, 'state');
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
    if (first) throw first;
  }

  async function readLive(paths, declared) {
    const { state, other } = splitPaths(paths);
    const result = await layer1.readLive(other);
    if (state.length > 0) Object.assign(result, await layer2.readLive(state, declared));
    return result;
  }

  return { snapshot, precheck, apply, restore, readLive };
}
