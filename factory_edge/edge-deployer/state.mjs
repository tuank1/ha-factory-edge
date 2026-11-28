// The deployer's state file. An unreadable file is never treated as fresh.

export const freshState = () => ({
  version: 1,
  current: null,
  lastHandled: null,
  failed: [],
  rollbackPoints: [],
  inFlight: null,
  outbox: [],
  manifest: null,
});

function unreadable(message, cause) {
  return Object.assign(new Error(`state file unreadable: ${message}`), { code: 'STATE_UNREADABLE', cause });
}

export async function readState({ fs, file }) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return freshState();
    throw unreadable(err?.code ?? 'read error', err);
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch (err) {
    throw unreadable('invalid JSON', err);
  }
  if (state === null || typeof state !== 'object' || Array.isArray(state) || state.version !== 1) {
    throw unreadable('unsupported version');
  }
  return state;
}

export async function writeState({ fs, file, state }) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await fs.rename(tmp, file);
}
