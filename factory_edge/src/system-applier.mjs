// Layer 3 applier: the same five methods as the other appliers, for declared system state (system/ files).
// App versions (to the store's latest only), options and boot are deployed behind a partial backup that is restored
// on failure. Marketplace (HACS) versions are installed after the apps, then Core versions. OS differences are still refused. Apps are never installed or uninstalled. Nothing is ever removed. Logs and errors name kinds and ids, never a declared or live value.
import { compareVersions, diffSystem, parseSystem } from './system.mjs';

const SYSTEM_PREFIX = 'system/';
const VERSIONS = 'system/versions.yaml';
const HACS = 'system/hacs.yaml';
const POLL_MS = 10_000;
const WAIT_MS = 180_000;
const CORE_WAIT_MS = 20 * 60_000;
const APP_WAIT_MS = 10 * 60_000;
const HACS_WAIT_MS = 10 * 60_000;
const CORE_START_MINUTES = 20;

const isSystemPath = (path) => typeof path === 'string' && path.startsWith(SYSTEM_PREFIX);
const nonEmpty = (v) => typeof v === 'string' && v !== '';
const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byKindId = (a, b) => byCode(a.kind, b.kind) || byCode(a.id, b.id);

const isDigit = (c) => c >= '0' && c <= '9';
// The version without its leading v when it is an optional v, a digit, then only digits and dots; else null.
const plainVersion = (version) => {
  if (typeof version !== 'string') return null;
  const bare = version.startsWith('v') ? version.slice(1) : version;
  return isDigit(bare.charAt(0)) && [...bare].every((c) => c === '.' || isDigit(c)) ? bare : null;
};
// True only when both versions are plain and `want` is lower. Commit ids and suffixed versions are never a downgrade.
const isHacsDowngrade = (want, have) => {
  const a = plainVersion(want);
  const b = plainVersion(have);
  return a !== null && b !== null && compareVersions(a, b) < 0;
};

export function makeSystemApplier({ supervisor, fs, recordFile, marketplace, sleep = async () => {}, mono = null, log = () => {} }) {
  // The apps covered by the backup taken for this deploy; apply writes no other app.
  let backedUp = null;
  // Whether startMinutes returned the longer Core window (true) or the fallback (false) for this deploy; null when it did not run.
  let longWindow = null;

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
    const repos = Object.keys(declared.hacs);
    if (repos.length > 0) {
      try {
        const rows = await marketplace.list();
        live.hacs = {};
        live.hacsRows = {};
        for (const row of rows) {
          live.hacs[row.full_name] = row.installed_version;
          live.hacsRows[row.full_name] = row;
        }
      } catch {
        for (const repo of repos) incomplete.push({ kind: 'hacs', id: repo });
        return { live, incomplete };
      }
    }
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
        live.apps[slug] = { version: info.version, version_latest: info.version_latest, boot: info.boot, options: info.options, state: info.state };
        if ('version' in declared.apps[slug] && !nonEmpty(info.version)) incomplete.push({ kind: 'app', id: slug });
      }
    }
    return { live, incomplete };
  }

  // Decides what the declared files need and makes no write. `problems` are log lines; the plan is usable only without them.
  async function evaluate(files) {
    let declared;
    try {
      declared = parseSystem({ versions: files[VERSIONS] ?? null, hacs: files[HACS] ?? null });
    } catch (err) {
      return { problems: ['system check: ' + err.message] };
    }
    // The deployer never manages itself: diffSystem decides which slugs those are.
    const selves = diffSystem({ apps: declared.apps }, { apps: {} }).refused;
    if (selves.length > 0) {
      return { problems: ['the deployer never manages itself: ' + selves.map((s) => s.id).join(', ')] };
    }
    const { live, incomplete } = await readLive(declared);
    if (incomplete.length > 0) {
      return { problems: incomplete.sort(byKindId).map((e) => `live read incomplete: ${e.kind} ${e.id}`) };
    }
    const plan = diffSystem(declared, live);
    if (plan.notLive.length > 0) {
      return { problems: plan.notLive.map((e) => `not live: ${e.kind} ${e.id}`) };
    }
    // Only app version, options, boot, Core version and Marketplace (HACS) versions are deployable so far. The Supervisor updates an app to its latest version only.
    const problems = [];
    if (plan.core !== null && compareVersions(plan.core, live.core) < 0) problems.push('system change refused: core downgrade');
    const downgraded = new Set();
    for (const a of plan.apps.slice().sort((x, y) => byCode(x.slug, y.slug))) {
      if ('version' in a && compareVersions(a.version, live.apps[a.slug].version) < 0) {
        downgraded.add(a.slug);
        problems.push('system change refused: app downgrade ' + a.slug);
      }
    }
    for (const h of plan.hacs) {
      if (isHacsDowngrade(h.version, live.hacs[h.repo])) problems.push('system change refused: hacs downgrade ' + h.repo);
    }
    if (plan.os !== null) problems.push('system change not enabled yet: os os');
    for (const a of plan.apps) {
      if ('version' in a && !downgraded.has(a.slug) && a.version !== live.apps[a.slug].version_latest) problems.push('version not available: app ' + a.slug);
    }
    if (plan.hacs.length > 0) {
      let accepted = false;
      try {
        accepted = (await marketplace.info())?.warning_accepted === true;
      } catch {
        accepted = false;
      }
      if (!accepted) {
        problems.push('hacs needs the Marketplace warning accepted');
        for (const h of plan.hacs) problems.push('hacs version differs from live: ' + h.repo);
      }
    }
    if (problems.length > 0) return { problems };
    return { problems: [], declared, live, plan };
  }

  // Throws unless every declared value is deployable. No Supervisor write is made.
  async function check(files) {
    const result = await evaluate(files);
    if (result.problems.length > 0) return fail(result.problems, 'system check failed');
    if (result.plan.apps.length === 0 && result.plan.core === null && result.plan.hacs.length === 0) log('system check passed: nothing to change');
    return result;
  }

  async function snapshot(files, removed, meta) {
    backedUp = null;
    longWindow = null;
    const record = await readRecord();
    const point = { record, backup: null };
    const system = onlySystem(files);
    if (await unchanged(system, removed)) return point;
    const result = await evaluate(system);
    if (result.problems.length > 0 || (result.plan.apps.length === 0 && result.plan.core === null && result.plan.hacs.length === 0)) return point;
    const apps = result.plan.apps.map((a) => a.slug).sort(byCode);
    const homeassistant = result.plan.core !== null || result.plan.hacs.length > 0;
    const sha = meta?.sha;
    if (typeof sha !== 'string' || sha.length !== 40) throw new Error('system backup needs the deploy sha');
    const backup = await supervisor.backupPartial({ name: 'factory-' + sha.slice(0, 7), apps, homeassistant });
    log('system backup taken: ' + backup);
    backedUp = new Set(apps);
    return { record, backup, apps, homeassistant };
  }

  async function precheck(files, removed) {
    const system = onlySystem(files);
    if (await unchanged(system, removed)) return;
    const result = await check(system);
    if (longWindow === false && result.plan.core !== null) throw new Error('core update needs the longer start window');
  }

  // Waits until every app in `slugs` reports started: polls every 10 seconds, for up to 3 minutes.
  async function waitStarted(slugs) {
    let pending = slugs;
    for (let waited = 0; ; waited += POLL_MS) {
      const next = [];
      for (const slug of pending) if ((await supervisor.appInfo(slug)).state !== 'started') next.push(slug);
      pending = next;
      if (pending.length === 0) return;
      if (waited >= WAIT_MS) return fail(pending.map((slug) => 'app not started: ' + slug), 'app not started: ' + pending[0]);
      await sleep(POLL_MS);
    }
  }

  // After an update call with no answer: waits until `read` reports `want`, polling every 10 seconds until `limitMs`
  // have passed since `start` (a `mono` reading taken before the update call; without a clock, the sleeps are counted).
  async function waitVersion(read, want, limitMs, what, start) {
    for (let slept = 0; ; slept += POLL_MS) {
      let version;
      try {
        version = await read();
      } catch {
        version = undefined;
      }
      if (version === want) return;
      if ((mono ? mono() - start : slept) >= limitMs) return fail([what], what);
      await sleep(POLL_MS);
    }
  }

  // Installs each planned repository's declared version, then restarts Core once when the Marketplace reports pending-restart.
  async function installHacs(declared, live, plan) {
    const repos = plan.hacs.map((h) => h.repo).sort(byCode);
    for (const repo of repos) {
      const want = declared.hacs[repo];
      const start = mono ? mono() : 0;
      const sent = await marketplace.install(live.hacsRows[repo].id, want);
      if (sent?.answered === false) {
        const read = async () => (await marketplace.list()).find((r) => r.full_name === repo)?.installed_version;
        await waitVersion(read, want, HACS_WAIT_MS, 'hacs not updated: ' + repo, start);
      }
    }
    const rows = await marketplace.list();
    const after = (repo) => rows.find((r) => r.full_name === repo);
    const stale = repos.find((repo) => after(repo)?.installed_version !== declared.hacs[repo]);
    if (stale !== undefined) return fail(['hacs not updated: ' + stale], 'hacs not updated: ' + stale);
    if (repos.some((repo) => after(repo).status === 'pending-restart')) await supervisor.restartCore();
  }

  async function apply(files, previous, removed) {
    const system = onlySystem(files);
    if (await unchanged(system, removed)) return;
    const { declared, live, plan } = await check(system);
    const unprotected = plan.apps.filter((a) => backedUp === null || !backedUp.has(a.slug));
    if (unprotected.length > 0) {
      return fail(unprotected.map((a) => 'system app not in backup: ' + a.slug), 'system app not in backup: ' + unprotected[0].slug);
    }
    const mustBeBack = [];
    for (const entry of [...plan.apps].sort((a, b) => byCode(a.slug, b.slug))) {
      const { slug } = entry;
      const wasStarted = live.apps[slug].state === 'started';
      if ('version' in entry) {
        const start = mono ? mono() : 0;
        const sent = await supervisor.updateApp(slug);
        if (sent?.answered === false) {
          await waitVersion(async () => (await supervisor.appInfo(slug)).version, live.apps[slug].version_latest, APP_WAIT_MS, 'app not updated: ' + slug, start);
        }
      }
      if (entry.options !== undefined) {
        await supervisor.setAppOptions(slug, declared.apps[slug].options);
        if (wasStarted) {
          await supervisor.restartApp(slug);
          log('system app restarted: ' + slug);
        }
      }
      if (entry.boot !== undefined) await supervisor.setAppBoot(slug, entry.boot);
      if (wasStarted) mustBeBack.push(slug);
    }
    await waitStarted(mustBeBack);
    if (plan.hacs.length > 0) await installHacs(declared, live, plan);
    if (plan.core !== null) {
      const want = declared.core;
      const start = mono ? mono() : 0;
      const sent = await supervisor.updateCore(want);
      if (sent?.answered === false) {
        await waitVersion(async () => (await supervisor.coreInfo()).version, want, CORE_WAIT_MS, 'core not updated', start);
      }
    }
    const record = await readRecord();
    Object.assign(record, system);
    for (const path of removed || []) if (isSystemPath(path)) delete record[path];
    await writeRecord(record);
  }

  // The start window for this deploy: longer when Core is to be updated. Reads live Core itself and never throws.
  async function startMinutes(files, settings) {
    const fallback = settings.start_minutes;
    longWindow = false;
    try {
      const system = onlySystem(files);
      if (await unchanged(system, [])) return fallback;
      const declared = parseSystem({ versions: system[VERSIONS] ?? null, hacs: system[HACS] ?? null });
      if (declared.core == null) return fallback;
      const live = (await supervisor.coreInfo()).version;
      if (!nonEmpty(live) || live === declared.core) return fallback;
      longWindow = true;
      return Math.max(CORE_START_MINUTES, fallback);
    } catch {
      return fallback;
    }
  }

  async function restore(point) {
    await writeRecord(point.record);
    if (point.backup) {
      await supervisor.restorePartial(point.backup, { apps: point.apps, homeassistant: point.homeassistant });
      log('system backup restored: ' + point.backup);
    }
  }

  // The hourly drift read (no declared map): the recorded versions text with `core` swapped for the live Core when they differ.
  async function coreDriftText(text) {
    let parsed;
    try {
      parsed = parseSystem({ versions: text, hacs: null });
    } catch {
      return text;
    }
    if (parsed.core == null) return text;
    let live;
    try {
      live = (await supervisor.coreInfo())?.version;
    } catch {
      live = undefined;
    }
    if (!nonEmpty(live)) {
      log('system drift read had no answer: core');
      return text;
    }
    if (live === parsed.core) return text;
    return JSON.stringify({ ...JSON.parse(text), core: live });
  }

  // The hourly drift read: the recorded hacs text with each declared version swapped for the live one when they differ.
  async function hacsDriftText(text) {
    let components;
    try {
      components = parseSystem({ versions: null, hacs: text }).hacs;
    } catch {
      return text;
    }
    if (Object.keys(components).length === 0) return text;
    const moved = {};
    try {
      for (const row of await marketplace.list()) {
        const repo = row.full_name;
        const live = row.installed_version;
        if (Object.hasOwn(components, repo) && nonEmpty(live) && live !== components[repo]) moved[repo] = live;
      }
    } catch {
      log('system drift read had no answer: hacs');
      return text;
    }
    if (Object.keys(moved).length === 0) return text;
    return JSON.stringify({ ...JSON.parse(text), components: { ...components, ...moved } });
  }

  // The last deployed text, else the declared one: this layer has no live copy of a file to compare. The hourly read
  // (no declared map) also compares the declared Core and Marketplace versions with the live ones.
  async function readLivePaths(paths, declared) {
    const record = await readRecord();
    const result = {};
    for (const path of paths) {
      if (!isSystemPath(path)) {
        log('system applier ignores a path outside system/: ' + path);
        continue;
      }
      const text = Object.hasOwn(record, path) ? record[path] : declared?.[path];
      if (typeof text !== 'string') continue;
      const hourly = declared == null && Object.hasOwn(record, path);
      if (hourly && path === VERSIONS) result[path] = await coreDriftText(text);
      else if (hourly && path === HACS) result[path] = await hacsDriftText(text);
      else result[path] = text;
    }
    return result;
  }

  return { snapshot, precheck, apply, startMinutes, restore, readLive: readLivePaths };
}
