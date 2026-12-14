// Entry point for the Home Assistant add-on: reads the add-on options, wires the edge deployer and loops.
// buildDeployer takes everything from outside so tests can use fakes.
import nodeFs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { makeEdgeGitHub } from '../../edge-deployer/src/github.mjs';
import { makeEdgeDeployer } from '../../edge-deployer/src/loop.mjs';
import { validateSettings, withDefaults } from '../../edge-deployer/src/settings.mjs';
import { makeHaApplier } from './applier.mjs';
import { makeHaWs } from './ha-ws.mjs';
import { makeHaProbe } from './health.mjs';
import { makeLayeredApplier } from './layers.mjs';
import { makeStateApplier } from './state-applier.mjs';
import { makeStateKinds } from './state-kinds.mjs';
import { makeSupervisor } from './supervisor.mjs';
import { makeMarketplace } from './marketplace.mjs';
import { makeSystemApplier } from './system-applier.mjs';

const OPTIONS_FILE = '/data/options.json';
const STATE_FILE = '/data/edge-state.json';
const STATE_RECORD_FILE = '/data/ha-state-record.json';
const SYSTEM_RECORD_FILE = '/data/ha-system-record.json';
const CONFIG_DIR = '/homeassistant';
const FIELD = /^[a-z_]+/;

export const nodeSupported = (version) => Number.parseInt(String(version).split('.')[0], 10) >= 22;

const realClock = {
  now: () => new Date(),
  mono: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export const timestampedLog = (write, now) => (line) => write(now().toISOString() + ' ' + String(line));

const list = (v) => (Array.isArray(v) ? v : []);

function settingsFrom(options) {
  const s = {
    repo: options.repo,
    project: options.project,
    env: options.env,
    source_dir: options.source_dir,
    managed_paths: options.managed_paths,
    deny_paths: list(options.deny_paths),
    watch_minutes: options.watch_minutes,
    signal_minutes: options.signal_minutes,
    poll_seconds: options.poll_seconds,
    energy_entities: list(options.energy_entities),
    check_repairs: options.check_repairs === true,
  };
  if (typeof options.deadman_url === 'string' && options.deadman_url !== '') s.deadman_url = options.deadman_url;
  return withDefaults(s);
}

export function buildDeployer({ options, env, fetch, fs, clock, WebSocket, log = () => {} }) {
  const settings = settingsFrom(options ?? {});
  const errors = validateSettings(settings);
  if (errors.length > 0) {
    // Only the field names go out: validation text can quote a value.
    const fields = [...new Set(errors.map((e) => e.match(FIELD)?.[0] ?? 'settings'))];
    throw new Error(`invalid settings: ${fields.join(', ')}`);
  }
  if (typeof settings.source_dir !== 'string' || settings.source_dir === '') {
    throw new Error('invalid settings: source_dir');
  }
  if (typeof options.github_token !== 'string' || options.github_token === '') {
    throw new Error('invalid settings: github_token');
  }
  const supervisorToken = env.SUPERVISOR_TOKEN;
  if (typeof supervisorToken !== 'string' || supervisorToken === '') {
    throw new Error('SUPERVISOR_TOKEN is not set');
  }

  const gh = makeEdgeGitHub({ token: options.github_token, repo: settings.repo, fetch, sleep: clock.sleep, log });
  const supervisor = makeSupervisor({ token: supervisorToken, fetch, log });
  const fileApplier = makeHaApplier({ fs, configDir: CONFIG_DIR, sourceDir: settings.source_dir, settings, supervisor, log });
  // The ws client connects on its first call, so nothing opens until a state/ file is deployed.
  const ws = makeHaWs({ WebSocket, token: supervisorToken, log });
  const kinds = makeStateKinds({ ws, log });
  const stateApplier = makeStateApplier({ kinds, fs, recordFile: STATE_RECORD_FILE, log });
  const marketplace = makeMarketplace({ ws, log });
  const systemApplier = makeSystemApplier({ supervisor, marketplace, fs, recordFile: SYSTEM_RECORD_FILE, sleep: clock.sleep, mono: clock.mono, log });
  const applier = makeLayeredApplier({ files: fileApplier, state: stateApplier, system: systemApplier });
  const probe = makeHaProbe({ supervisor, settings, clock });

  const ping = (ok) => {
    if (!settings.deadman_url) return;
    const url = ok ? settings.deadman_url : `${settings.deadman_url.replace(/\/+$/, '')}/fail`;
    Promise.resolve()
      .then(() => fetch(url))
      .catch(() => log('dead-man ping failed'));
  };

  const deployer = makeEdgeDeployer({
    settings,
    gh,
    applier,
    probe,
    fs,
    stateFile: STATE_FILE,
    clock,
    sleep: clock.sleep,
    ping,
    log,
  });
  return { deployer, settings };
}

async function run() {
  const log = timestampedLog((s) => console.log(s), realClock.now);
  if (!nodeSupported(process.versions.node)) {
    log(`Node 22 or newer is required, found ${process.versions.node}`);
    process.exit(1);
  }
  let options;
  try {
    options = JSON.parse(await nodeFs.readFile(OPTIONS_FILE, 'utf8'));
  } catch {
    log('cannot read /data/options.json');
    process.exit(1);
  }
  let deployer;
  let settings;
  try {
    ({ deployer, settings } = buildDeployer({ options, env: process.env, fetch: globalThis.fetch, fs: nodeFs, clock: realClock, WebSocket: globalThis.WebSocket, log }));
  } catch (err) {
    log(String(err?.message ?? err).slice(0, 200));
    process.exit(1);
  }
  // With init: false and no s6, node is PID 1 and ignores SIGTERM unless handled.
  const stop = (signal) => {
    log(`${signal} received, stopping`);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  await deployer.start();
  for (;;) {
    await deployer.tick();
    await realClock.sleep(settings.poll_seconds * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
