// Marketplace (formerly HACS) client over the layer 2 websocket client.
// Only reads and installs one version of a repository that is already installed. It never sends an uninstall, a removal or a built-in replacement.
// Errors name the message type and HA's error code only.

export function makeMarketplace({ ws, log = () => {} }) {
  return {
    async info() {
      return ws.call('marketplace/info');
    },

    async list() {
      const rows = await ws.call('marketplace/repositories/list');
      return (Array.isArray(rows) ? rows : [])
        .filter((r) => r?.installed === true)
        .map((r) => ({ id: String(r.id), full_name: r.full_name, installed_version: r.installed_version, status: r.status }));
    },

    async install(id, version) {
      try {
        await ws.call('marketplace/repository/install', { repository: id, version });
      } catch (err) {
        if ((err?.code === 'timeout' || err?.code === 'closed') && err?.fromHa !== true) {
          log('marketplace install no answer: ' + id);
          return { answered: false };
        }
        throw err;
      }
      return { answered: true };
    },
  };
}
