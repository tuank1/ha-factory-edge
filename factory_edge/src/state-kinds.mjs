// Layer 2 reads and writes over the HA websocket: helpers, Energy prefs, storage-mode dashboards.
// Update only: a helper or dashboard that is not live is an error, never made here.
// Logs name the kind and id, never a value.

const LOVELACE = 'lovelace';
const NOT_FOUND = 'config_not_found';

export function makeStateKinds({ ws, log }) {
  const readDashboardConfig = (urlPath) => ws.call('lovelace/config', urlPath === LOVELACE ? {} : { url_path: urlPath });

  async function readConfigOrUndefined(urlPath) {
    try {
      return await readDashboardConfig(urlPath);
    } catch (e) {
      if (e && e.code === NOT_FOUND) return undefined;
      throw e;
    }
  }

  // One list call per helper domain and one dashboards list, only when asked for.
  async function readLists(keys, needDashboardList) {
    const helperLists = new Map();
    for (const k of keys) {
      if (k.kind !== 'helper') continue;
      const domain = k.id.split('.')[0];
      if (!helperLists.has(domain)) {
        log('read helper list ' + domain);
        helperLists.set(domain, await ws.call(domain + '/list', {}));
      }
    }
    let dashboards;
    if (needDashboardList) {
      log('read dashboard list');
      dashboards = await ws.call('lovelace/dashboards/list', {});
    }
    return { helperLists, dashboards };
  }

  const findHelper = (helperLists, helperId) => {
    const [domain, id] = helperId.split('.');
    return (helperLists.get(domain) || []).find((item) => item.id === id);
  };

  async function readLive(keys) {
    const { helperLists, dashboards } = await readLists(
      keys,
      keys.some((k) => k.kind === 'dashboard' && k.field !== 'config'),
    );
    let prefs;
    const configs = new Map();
    const live = {};
    for (const k of keys) {
      if (k.kind === 'helper') {
        const item = findHelper(helperLists, k.id);
        live[k.key] = item ? item[k.field] : undefined;
      } else if (k.kind === 'energy') {
        if (prefs === undefined) {
          log('read energy prefs');
          prefs = (await ws.call('energy/get_prefs', {})) || {};
        }
        live[k.key] = prefs[k.field];
      } else if (k.field === 'config') {
        if (!configs.has(k.id)) {
          log('read dashboard config ' + k.id);
          configs.set(k.id, await readConfigOrUndefined(k.id));
        }
        live[k.key] = configs.get(k.id);
      } else {
        const item = (dashboards || []).find((d) => d.url_path === k.id);
        live[k.key] = item ? item[k.field] : undefined;
      }
    }
    return live;
  }

  // Groups keys by helper, dashboard and energy so each is one write call.
  function group(keys) {
    const helpers = new Map();
    const dashboards = new Map();
    const energy = {};
    let hasEnergy = false;
    for (const k of keys) {
      if (k.kind === 'helper') {
        if (!helpers.has(k.id)) helpers.set(k.id, {});
        helpers.get(k.id)[k.field] = k.value;
      } else if (k.kind === 'energy') {
        energy[k.field] = k.value;
        hasEnergy = true;
      } else {
        if (!dashboards.has(k.id)) dashboards.set(k.id, { meta: {}, hasMeta: false, config: undefined, hasConfig: false });
        const d = dashboards.get(k.id);
        if (k.field === 'config') {
          d.config = k.value;
          d.hasConfig = true;
        } else {
          d.meta[k.field] = k.value;
          d.hasMeta = true;
        }
      }
    }
    return { helpers, dashboards, energy: hasEnergy ? energy : undefined };
  }

  async function write(keys) {
    if (keys.length === 0) return;
    const { helpers, dashboards, energy } = group(keys);
    const { helperLists, dashboards: dashboardList } = await readLists(
      keys,
      [...dashboards.keys()].some((id) => id !== LOVELACE),
    );

    // Every live check comes before the first write call.
    const helperItems = new Map();
    for (const helperId of helpers.keys()) {
      const item = findHelper(helperLists, helperId);
      if (!item) throw new Error('not live: helper ' + helperId);
      helperItems.set(helperId, item);
    }
    const dashboardIds = new Map();
    for (const [urlPath, d] of dashboards) {
      if (urlPath !== LOVELACE) {
        const item = dashboardList.find((x) => x.url_path === urlPath);
        if (!item) throw new Error('not live: dashboard ' + urlPath);
        dashboardIds.set(urlPath, item.id);
      }
      if (!d.hasMeta) {
        log('read dashboard config ' + urlPath);
        if ((await readConfigOrUndefined(urlPath)) === undefined) throw new Error('not live: dashboard ' + urlPath);
      }
    }

    for (const [helperId, declared] of helpers) {
      const domain = helperId.split('.')[0];
      const { id, ...liveFields } = helperItems.get(helperId);
      log('write helper ' + helperId);
      await ws.call(domain + '/update', { [domain + '_id']: id, ...liveFields, ...declared });
    }
    if (energy) {
      log('write energy prefs');
      await ws.call('energy/save_prefs', energy);
    }
    for (const [urlPath, d] of dashboards) {
      if (d.hasMeta) {
        log('write dashboard ' + urlPath);
        await ws.call('lovelace/dashboards/update', { dashboard_id: dashboardIds.get(urlPath), ...d.meta });
      }
      if (d.hasConfig) {
        log('write dashboard config ' + urlPath);
        await ws.call('lovelace/config/save', urlPath === LOVELACE ? { config: d.config } : { url_path: urlPath, config: d.config });
      }
    }
  }

  return { readLive, write };
}
