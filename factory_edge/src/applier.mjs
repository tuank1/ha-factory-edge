// Home Assistant applier: writes repo-owned files into the config directory, runs the Supervisor
// config check, and reloads only what changed.
//
// A rollback point maps repo path to previous text, or null when the file did not exist. The fs has
// no directory listing, so snapshot() reads the exact managed file names, plus every file of the
// deploy when it is given them; any other file is added to the same point object the first time
// precheck or apply touches it.
import { isManaged } from '../../edge-deployer/src/drift.mjs';

// Refused in code whatever the settings say. Relative to the config directory. File names are
// refused at any depth.
const REFUSED_NAMES = ['secrets.yaml'];
const REFUSED_PREFIXES = ['.storage/', '.cloud/', 'custom_components/', 'home-assistant_v2.db'];

// Reload classes, in reload order. A file counts for a domain when its name is `<name>.yaml`
// or it lies under the folder `<name>/` (for example automations.yaml, automations/lights.yaml).
// Every other managed file (configuration.yaml, packages/, ...) needs a Core restart.
const RELOAD_CLASSES = [
  ['automation', 'automations'],
  ['script', 'scripts'],
  ['scene', 'scenes'],
  ['template', 'templates'],
];

function classify(rest) {
  for (const [domain, name] of RELOAD_CLASSES) {
    if (rest === `${name}.yaml` || rest.startsWith(`${name}/`)) return domain;
  }
  return null;
}

const dirname = (path) => path.slice(0, path.lastIndexOf('/'));
const basename = (path) => path.slice(path.lastIndexOf('/') + 1);

export function makeHaApplier({ fs, configDir, sourceDir, settings, supervisor, log = () => {} }) {
  const root = sourceDir.endsWith('/') ? sourceDir : `${sourceDir}/`;
  const base = configDir.replace(/\/+$/, '');

  // Config-relative path for a repo path we may touch, else null.
  function restOf(path) {
    if (typeof path !== 'string' || !path.startsWith(root)) return null;
    const rest = path.slice(root.length);
    if (rest.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
    if (REFUSED_NAMES.includes(basename(rest)) || REFUSED_PREFIXES.some((p) => rest.startsWith(p))) return null;
    return isManaged(path, settings) ? rest : null;
  }

  const target = (rest) => `${base}/${rest}`;

  async function read(rest) {
    try {
      return await fs.readFile(target(rest), 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function write(rest, text) {
    const to = target(rest);
    const tmp = `${dirname(to)}/.${basename(to)}.factory-tmp`;
    await fs.mkdir(dirname(to), { recursive: true });
    await fs.writeFile(tmp, text);
    try {
      await fs.rename(tmp, to);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  const put = (rest, text) => (text === null ? fs.rm(target(rest), { force: true }) : write(rest, text));

  // Entries of a repo-path map that we may touch, as [repoPath, configRelativePath, value].
  function allowed(map) {
    const out = [];
    for (const [path, value] of Object.entries(map ?? {})) {
      const rest = restOf(path);
      if (rest === null) log(`skipping ${path}: not a managed path`);
      else out.push([path, rest, value]);
    }
    return out;
  }

  // One restart when any changed file needs it, else one reload per changed domain.
  async function react(restPaths) {
    const domains = new Set();
    for (const rest of restPaths) {
      const domain = classify(rest);
      if (domain === null) {
        await supervisor.restartCore();
        return;
      }
      domains.add(domain);
    }
    for (const [domain] of RELOAD_CLASSES) {
      if (domains.has(domain)) await supervisor.reload(domain);
    }
  }

  let current = null; // the last point snapshot() returned

  // Allowed entries of a list of repo paths, as [repoPath, configRelativePath].
  const allowedPaths = (paths) => allowed(Object.fromEntries(paths.map((p) => [p, null]))).map(([p, r]) => [p, r]);

  async function snapshot(files, removed = []) {
    const point = {};
    for (const pattern of settings.managed_paths ?? []) {
      if (pattern.includes('*') || pattern.endsWith('/')) continue;
      const rest = restOf(pattern);
      if (rest !== null) point[pattern] = await read(rest);
    }
    for (const [path, rest] of allowed(files)) {
      if (!Object.hasOwn(point, path)) point[path] = await read(rest);
    }
    for (const [path, rest] of allowedPaths(removed)) {
      if (!Object.hasOwn(point, path)) point[path] = await read(rest);
    }
    current = point;
    return point;
  }

  async function readLive(paths) {
    const live = {};
    for (const [path, rest] of allowed(Object.fromEntries((paths ?? []).map((p) => [p, null])))) {
      const text = await read(rest);
      if (text !== null) live[path] = text;
    }
    return live;
  }

  // The Supervisor check reads live config, so write the new files, check, and put the old ones
  // back on any failure. Nothing is reloaded or restarted here.
  async function precheck(files, removed = []) {
    const written = [];
    let ok = false;
    try {
      for (const [path, rest] of allowedPaths(removed)) {
        const before = await read(rest);
        if (current && !Object.hasOwn(current, path)) current[path] = before;
        if (before === null) continue;
        await put(rest, null);
        written.push([rest, before]);
      }
      for (const [path, rest, text] of allowed(files)) {
        const before = await read(rest);
        if (current && !Object.hasOwn(current, path)) current[path] = before;
        if (before === text) continue;
        await write(rest, text);
        written.push([rest, before]);
      }
      ok = (await supervisor.checkConfig()).ok === true;
    } finally {
      if (!ok) {
        for (const [rest, before] of written.reverse()) await put(rest, before);
      }
    }
    if (!ok) throw new Error('config check failed');
  }

  async function apply(files, previous, removed = []) {
    const changed = [];
    for (const [path, rest] of allowedPaths(removed)) {
      const before = await read(rest);
      if (current && !Object.hasOwn(current, path)) current[path] = before;
      if (before !== null) await put(rest, null);
      if (before !== null || previous?.[path] != null) changed.push(rest);
    }
    for (const [path, rest, text] of allowed(files)) {
      if (previous?.[path] === text) continue;
      if (current && !Object.hasOwn(current, path)) current[path] = previous?.[path] ?? null;
      await write(rest, text);
      changed.push(rest);
    }
    await react(changed);
  }

  async function restore(point) {
    const changed = [];
    for (const [, rest, text] of allowed(point)) {
      if ((await read(rest)) === text) continue;
      await put(rest, text);
      changed.push(rest);
    }
    await react(changed);
  }

  return { snapshot, precheck, apply, restore, readLive };
}
