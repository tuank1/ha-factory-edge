// Health probe for Home Assistant. Output is check names and booleans plus `at`: no state text, no error messages.

const BAD_STATES = ['unavailable', 'unknown'];

export function makeHaProbe({ supervisor, settings, clock }) {
  let baselineIds = null;

  const attempt = async (fn) => {
    try {
      return (await fn()) === true;
    } catch {
      return false;
    }
  };

  // Take the repair ids before apply. If the list is unavailable the baseline stays unset.
  async function baseline() {
    baselineIds = null;
    if (settings.check_repairs === false) return;
    try {
      baselineIds = new Set(await supervisor.listRepairs());
    } catch {
      baselineIds = null;
    }
  }

  async function probe() {
    const checks = [];
    const add = async (name, fn) => checks.push({ name, ok: await attempt(fn) });

    await add('api_up', () => supervisor.apiUp());
    await add('config_valid', async () => (await supervisor.checkConfig()).ok === true);

    if (settings.check_repairs !== false) {
      await add('no_new_repairs', async () => {
        if (baselineIds === null) return false;
        const now = await supervisor.listRepairs();
        return now.every((id) => baselineIds.has(id));
      });
    }

    for (const id of settings.energy_entities ?? []) {
      await add(`entity.${id}`, async () => {
        const state = await supervisor.entityState(id);
        return typeof state === 'string' && !BAD_STATES.includes(state);
      });
    }

    return { ok: checks.every((c) => c.ok), checks, at: clock.now().toISOString() };
  }

  return Object.assign(probe, { baseline });
}
