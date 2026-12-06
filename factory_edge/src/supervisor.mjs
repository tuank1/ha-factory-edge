// Supervisor client for the add-on. The token goes only in the Authorization header.
// Errors carry method, path and status only: never a response body, never the token.

const BASE = 'http://supervisor';
const RELOADABLE = ['automation', 'script', 'scene', 'template'];
const APP_SLUG = /^[a-z0-9_-]+$/;
const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;

export function makeSupervisor({ token, fetch, log = () => {} }) {
  if (typeof token !== 'string' || token === '') throw new Error('supervisor token is required');

  const scrub = (text) => String(text).split(token).join('[redacted]');
  const say = (line) => log(scrub(line));

  async function call(method, path, body = {}, unanswered = 'unreachable') {
    let res;
    try {
      res = await fetch(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      say(`supervisor ${method} ${path} ${unanswered}`);
      throw new Error(`supervisor ${method} ${path} ${unanswered}`);
    }
    say(`supervisor ${method} ${path} ${res.status}`);
    return res;
  }

  const fail = (method, path, res) => new Error(`supervisor ${method} ${path} failed: ${res.status}`);

  async function read(path) {
    const res = await call('GET', path);
    if (!res.ok) throw fail('GET', path, res);
    const body = await res.json();
    return body?.data ?? {};
  }

  async function post(path, body) {
    const res = await call('POST', path, body);
    if (!res.ok) throw fail('POST', path, res);
    return res;
  }

  // An update can outlast fetch's own timeout, so a thrown fetch is "no answer", not a failure. Any status is still checked.
  async function postUpdate(path, body) {
    let res;
    try {
      res = await call('POST', path, body, 'no answer');
    } catch {
      return { answered: false };
    }
    if (!res.ok) throw fail('POST', path, res);
    return { answered: true };
  }

  const checkSlug = (slug) => {
    if (typeof slug !== 'string' || !APP_SLUG.test(slug)) throw new Error('invalid app slug');
    return slug;
  };
  const sortedSlugs = (apps) => (Array.isArray(apps) ? apps : []).map(checkSlug).sort();

  return {
    async checkConfig() {
      const path = '/core/check';
      const res = await call('POST', path);
      // The Supervisor answers 400 when the configuration is invalid.
      if (res.status === 400) return { ok: false };
      if (!res.ok) throw fail('POST', path, res);
      const body = await res.json().catch(() => null);
      return { ok: body?.result === 'ok' };
    },

    async reload(domain) {
      if (!RELOADABLE.includes(domain)) {
        throw new Error('reload is only allowed for automation, script, scene and template');
      }
      await post(`/core/api/services/${domain}/reload`);
    },

    async restartCore() {
      await post('/core/restart');
    },

    async apiUp() {
      try {
        const res = await call('GET', '/core/api/');
        return res.ok === true;
      } catch {
        return false;
      }
    },

    async entityState(id) {
      if (typeof id !== 'string' || !ENTITY_ID.test(id)) throw new Error('invalid entity id');
      const path = `/core/api/states/${id}`;
      const res = await call('GET', path);
      if (!res.ok) throw fail('GET', path, res);
      const body = await res.json();
      return String(body?.state);
    },

    coreInfo: () => read('/core/info'),

    osInfo: () => read('/os/info'),

    appList: () => read('/addons'),

    async appInfo(slug) {
      if (typeof slug !== 'string' || !APP_SLUG.test(slug)) throw new Error('invalid app slug');
      const d = await read(`/addons/${slug}/info`);
      return {
        version: d.version,
        version_latest: d.version_latest,
        installed: d.installed,
        state: d.state,
        boot: d.boot,
        options: d.options,
      };
    },

    async backupPartial({ name, apps, homeassistant }) {
      const res = await post('/backups/new/partial', { name, addons: sortedSlugs(apps), homeassistant: homeassistant === true });
      const body = await res.json().catch(() => null);
      const slug = body?.data?.slug;
      if (typeof slug !== 'string' || !APP_SLUG.test(slug)) throw new Error('supervisor POST /backups/new/partial returned no backup slug');
      return slug;
    },

    async restorePartial(slug, { apps, homeassistant }) {
      checkSlug(slug);
      await post(`/backups/${slug}/restore/partial`, { addons: sortedSlugs(apps), homeassistant: homeassistant === true });
    },

    updateApp: (slug) => postUpdate(`/addons/${checkSlug(slug)}/update`, {}),

    updateCore(version) {
      if (typeof version !== 'string' || version === '') throw new Error('invalid core version');
      return postUpdate('/core/update', { version });
    },

    async restartApp(slug) {
      await post(`/addons/${checkSlug(slug)}/restart`);
    },

    async setAppOptions(slug, options) {
      await post(`/addons/${checkSlug(slug)}/options`, { options });
    },

    async setAppBoot(slug, boot) {
      await post(`/addons/${checkSlug(slug)}/options`, { boot });
    },

    // Home Assistant lists repairs only over its websocket API. A websocket client is a later ticket.
    async listRepairs() {
      throw Object.assign(new Error('listing repairs is not supported yet'), { code: 'UNSUPPORTED' });
    },
  };
}
