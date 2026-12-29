// Edge deployer main loop: poll, check the pointer, deploy through an applier, prove health, watch, roll back
// from local files, report each step as a Deployment status. Every outside-world call is injected.
import { checkPointer } from './pointer.mjs';
import { buildManifest, diffManifest, driftMatchesTarget, isFolderManaged, isManaged } from './drift.mjs';
import { readProbe } from './probe.mjs';
import { validateSettings } from './settings.mjs';
import { freshState, readState, writeState } from './state.mjs';
import { formatStatus, githubState } from './status.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const msg = (e) => String(e?.message ?? e).slice(0, 200);
const sha7 = (s) => (typeof s === 'string' && /^[0-9a-f]{7}/.test(s) ? s.slice(0, 7) : '0000000');
const stamp = (d) => (typeof d?.created_at === 'string' ? Date.parse(d.created_at) : NaN);

const isSystemPath = (p) => p.startsWith('system/');

// A path under system/ and another managed path are added, changed or removed between two manifests.
function isMixed(before, after) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((p) => before[p] !== after[p]);
  return paths.some(isSystemPath) && paths.some((p) => !isSystemPath(p));
}

export function makeEdgeDeployer({ settings, gh, applier, probe, fs, stateFile, clock, sleep, ping, log }) {
  const env = `${settings.project}/${settings.env}`;
  const owner = String(settings.repo).split('/')[0];
  const managed = (p) => isManaged(p, settings);
  let state = null;
  let lastDrift = 0;

  const save = () => writeState({ fs, file: stateFile, state });

  async function flush() {
    while (state.outbox.length > 0) {
      const { id, state: st, description } = state.outbox[0];
      try {
        await gh.postStatus(id, { state: st, description });
      } catch (err) {
        log(`status post failed, left in the outbox: ${msg(err)}`);
        return;
      }
      state.outbox.shift();
      await save();
    }
  }

  // Queue behind anything already waiting, so statuses always go out oldest first.
  async function say(id, fields) {
    if (!Number.isInteger(id)) {
      log('no deployment id to report on');
      return;
    }
    const description = formatStatus({ project: settings.project, env: settings.env, ...fields });
    log('status: ' + description);
    state.outbox.push({ id, state: githubState(fields.status), description });
    await save();
    await flush();
  }

  function advance(rec) {
    const t = stamp(rec);
    const last = state.lastHandled;
    if (!Number.isInteger(rec.id) || Number.isNaN(t)) return;
    if (last && (t < stamp(last) || (t === stamp(last) && rec.id <= last.id))) return;
    state.lastHandled = { id: rec.id, created_at: rec.created_at };
  }

  // Restore a rollback point. The current sha and manifest go back with it, in the same state write as the report.
  async function rollback({ id, sha, to, why }) {
    log(`rolling back ${sha7(sha)}: ${why}`);
    try {
      await applier.restore(to.point);
    } catch (err) {
      log(`restore failed: ${msg(err)}`);
      state.halted = true;
      await say(id, { sha: sha7(sha), status: 'rollback_failed' });
      return;
    }
    state.current = to.sha ?? null;
    state.manifest = to.manifest ?? null;
    if ('currentId' in to) state.currentId = to.currentId;
    else delete state.currentId;
    state.driftKey = null;
    state.inFlight = null;
    if (!state.failed.includes(sha)) state.failed.push(sha);
    await say(id, { sha: sha7(sha), status: 'rolled_back', restored: to.sha ? sha7(to.sha) : undefined });
  }

  async function recover() {
    const f = state.inFlight;
    log(`restoring the in-flight deploy of ${sha7(f.sha)}`);
    await rollback({ id: f.id, sha: f.sha, to: f.to, why: 'crash during apply' });
  }

  const check = (deployment) =>
    checkPointer({ deployment, settings, state, owner, isOnDefault: (s) => gh.isOnDefault(s), isAncestor: (a, b) => gh.isAncestor(a, b) });

  // Poll once. Returns the newest record when it is valid and not yet handled; refused ones are reported here.
  async function poll() {
    const res = await gh.latestDeployments(env);
    const rec = res?.changed && Array.isArray(res.list) ? res.list[0] : null;
    if (!rec || typeof rec !== 'object' || rec.id === state.lastHandled?.id) return null;
    const verdict = await check(rec);
    if (verdict.ok) return { rec, verdict };
    advance(rec);
    await say(rec.id, { sha: sha7(rec.ref), status: 'refused', rule: verdict.rule });
    return null;
  }

  // Returns false when the drift read failed, so the tick pings not-ok.
  async function hourlyDrift() {
    if (clock.mono() - lastDrift < HOUR) return true;
    lastDrift = clock.mono();
    if (!state.manifest || !state.current) return true;
    let live;
    try {
      live = await applier.readLive(Object.keys(state.manifest));
    } catch (err) {
      log(`drift check failed: ${msg(err)}`);
      return false;
    }
    const d = diffManifest(state.manifest, buildManifest({ files: live, settings }));
    const paths = [...d.changed, ...d.missing].sort();
    const key = paths.length ? paths.join('\n') : null;
    if (key === (state.driftKey ?? null)) return true;
    state.driftKey = key;
    await save();
    if (key === null) return true;
    log(`drift in: ${paths.join(', ')}`);
    await say(state.currentId ?? state.lastHandled?.id, { sha: sha7(state.current), status: 'drift' });
    return true;
  }

  // Watch after `deployed`. Returns a newer valid record when one arrives, which ends the watch without `settled`.
  async function watch({ id, sha, to, sample }) {
    const interval = settings.probe_seconds * 1000;
    const end = clock.mono() + settings.watch_minutes * MIN;
    const hardEnd = end + settings.watch_minutes * MIN;
    let last = null;
    let unhealthy = 0;
    let unreadable = 0;
    let polled = clock.mono();
    for (;;) {
      const now = clock.mono();
      if (last === 'healthy' && now >= end) {
        await say(id, { sha: sha7(sha), status: 'settled' });
        return null;
      }
      if (now >= hardEnd) {
        await rollback({ id, sha, to, why: 'last probe still not healthy after the watch' });
        return null;
      }
      await sleep(Math.min(interval, (now < end ? end : hardEnd) - now));
      last = await sample();
      unhealthy = last === 'unhealthy' ? unhealthy + 1 : 0;
      unreadable = last === 'unreadable' ? unreadable + 1 : 0;
      if (unhealthy >= 2 || unreadable >= settings.unreadable_limit) {
        await rollback({ id, sha, to, why: `probe ${last} in a row` });
        return null;
      }
      if (clock.mono() - polled >= settings.poll_seconds * 1000) {
        polled = clock.mono();
        try {
          const next = await poll();
          if (next) return next;
        } catch (err) {
          log(`poll during watch failed: ${msg(err)}`);
        }
      }
    }
  }

  // Handle one record. Returns a newer record that superseded it during the watch, else null.
  async function handle({ rec, verdict }) {
    const { sha, kind } = verdict;
    const id = rec.id;
    const s7 = sha7(sha);
    const fail = async (what, err) => {
      log(`${what}: ${msg(err)}`);
      state.inFlight = null;
      await say(id, { sha: s7, status: 'failed' });
      return null;
    };
    advance(rec);
    await say(id, { sha: s7, status: 'received' });

    let files;
    let live;
    let modes;
    try {
      files = Object.fromEntries(Object.entries(await gh.fetchFiles(sha, managed)).filter(([p]) => managed(p)));
      if (typeof gh.fileModes === 'function') {
        const all = await gh.fileModes(sha);
        modes = Object.fromEntries(Object.entries(all ?? {}).filter(([p, m]) => Object.hasOwn(files, p) && (m === '100755' || m === '100644')));
      }
    } catch (err) {
      return fail('fetch failed', err);
    }

    // Rule 7: one kind per deploy. Only with a stored manifest, since a first deploy has nothing to compare with.
    if (state.manifest && isMixed(state.manifest, buildManifest({ files, settings }))) {
      await say(id, { sha: s7, status: 'refused', rule: 7 });
      return null;
    }

    // Drift: against the stored manifest, or on a first deploy against the files at the sha.
    const known = state.manifest ?? buildManifest({ files, settings });
    try {
      live = await applier.readLive(Object.keys(known), files);
    } catch (err) {
      return fail('reading live files failed', err);
    }
    const liveManifest = buildManifest({ files: live, settings });
    const d = diffManifest(known, liveManifest);
    const drifted = [...d.changed, ...d.missing];
    if (drifted.length > 0 && kind !== 'accept_drift') {
      // A promote carries on when the hand edits are already the version being promoted.
      const matching =
        kind === 'promote' &&
        Boolean(state.manifest) &&
        driftMatchesTarget({ diff: d, live: liveManifest, target: buildManifest({ files, settings }) });
      if (!matching) {
        log(`drift in: ${drifted.join(', ')}`);
        await say(id, { sha: s7, status: 'drift' });
        return null;
      }
      log(`drift matches target, continuing: ${d.changed.join(', ')}`);
    }

    // Files the last deploy put live that the new sha no longer has. Only folder-managed ones are deleted.
    const gone = Object.keys(state.manifest ?? {}).filter((p) => managed(p) && !Object.hasOwn(files, p));
    const named = gone.filter((p) => !isFolderManaged(p, settings)).sort();
    if (named.length > 0) {
      log(`named file missing at ${s7}: ${named[0]}`);
      return fail('deploy refused', 'a named managed file is gone');
    }
    const removed = gone.sort();
    if (removed.length > 0) log(`removing ${removed.length} file(s): ${removed.join(', ')}`);

    const to = { point: null, sha: state.current, manifest: state.manifest };
    if ('currentId' in state) to.currentId = state.currentId;
    try {
      to.point = await applier.snapshot(files, removed, modes ? { sha, modes } : { sha });
    } catch (err) {
      return fail('snapshot failed', err);
    }
    state.rollbackPoints = [...state.rollbackPoints, to].slice(-2);
    state.inFlight = { id, sha, to };
    await save();

    let startMinutes = settings.start_minutes;
    if (typeof applier.startMinutes === 'function') {
      let asked;
      try {
        asked = await applier.startMinutes(files, settings);
      } catch {
        asked = undefined;
      }
      if (typeof asked === 'number' && Number.isFinite(asked) && asked > 0) startMinutes = asked;
      else log('start window invalid, using start_minutes');
    }

    try {
      await applier.precheck(files, removed);
    } catch (err) {
      return fail('precheck failed', err);
    }
    await say(id, { sha: s7, status: 'deploying' });
    try {
      await applier.apply(files, live, removed);
    } catch (err) {
      log(`apply failed: ${msg(err)}`);
      await rollback({ id, sha, to, why: 'apply failed' });
      return null;
    }

    const since = clock.now();
    let lastSeen = { state: 'unreadable', failing: [] };
    let lastAt = null;
    const sample = async () => {
      try {
        const result = await probe();
        let state = readProbe(result, { since });
        if (state !== 'unreadable') {
          const at = Date.parse(result.at);
          if (lastAt !== null && !(at > lastAt)) state = 'unreadable';
          else lastAt = at;
        }
        const failing = state === 'unhealthy' ? result.checks.filter((c) => !c.ok).map((c) => c.name) : [];
        lastSeen = { state, failing };
        return state;
      } catch (err) {
        log(`probe failed: ${msg(err)}`);
        lastSeen = { state: 'unreadable', failing: [] };
        return 'unreadable';
      }
    };
    const interval = settings.probe_seconds * 1000;
    const deadline = clock.mono() + startMinutes * MIN;
    while ((await sample()) !== 'healthy') {
      const left = deadline - clock.mono();
      if (left <= 0) {
        log(
          lastSeen.state === 'unhealthy'
            ? `probe: unhealthy checks: ${lastSeen.failing.slice(0, 10).map((n) => n.slice(0, 80)).join(', ')}`
            : 'probe: unreadable',
        );
        await rollback({ id, sha, to, why: 'no healthy probe after the apply' });
        return null;
      }
      await sleep(Math.min(interval, left));
    }

    state.current = sha;
    state.currentId = id;
    state.manifest = buildManifest({ files, settings });
    state.driftKey = null;
    state.inFlight = null;
    await say(id, { sha: s7, status: 'deployed' });
    return watch({ id, sha, to, sample });
  }

  return {
    async start() {
      const errors = validateSettings(settings);
      if (errors.length > 0) throw new Error(`invalid settings: ${errors.join('; ')}`);
      try {
        state = { ...freshState(), ...(await readState({ fs, file: stateFile })) };
      } catch (err) {
        state = null;
        log(`not deploying: ${msg(err)}`);
        ping(false);
        return { ok: false };
      }
      lastDrift = clock.mono();
      if (state.halted) log('a rollback failed earlier: all deploys stay stopped');
      else if (state.inFlight) await recover();
      return { ok: true };
    },

    async tick() {
      if (!state) {
        ping(false);
        return;
      }
      let driftOk = true;
      try {
        if (state.inFlight && !state.halted) await recover();
        await flush();
        if (!state.halted) {
          const first = await poll();
          let next = first;
          while (next && !state.halted) next = await handle(next);
          if (!first) driftOk = await hourlyDrift();
        }
      } catch (err) {
        log(`tick failed: ${msg(err)}`);
        ping(false);
        return;
      }
      ping(driftOk && !state.halted);
    },
  };
}
