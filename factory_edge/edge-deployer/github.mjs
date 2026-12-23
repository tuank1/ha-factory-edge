// Edge deployer GitHub client: reads, Deployment statuses, and creating Deployments (used for deployer update reports). Nothing else is called.
// The token comes from the caller. Error text is redacted before it leaves this module.
const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';

// A path that could be spelled to dodge a deny path (`config/./secrets.yaml`) is never fetched.
const oddPath = (p) =>
  typeof p !== 'string' || p === '' || p.startsWith('/') || p.includes('\\') || p.split('/').some((s) => s === '' || s === '.' || s === '..');

export function makeEdgeGitHub({ token, repo, fetch, branch = 'main', sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {} }) {
  const redact = (e) => {
    let text = String(e?.message ?? e);
    if (token) text = text.split(token).join('[redacted]');
    return text.replace(/\b(?:gh[a-z]_|github_pat_|lin_)\w+/g, '[redacted]').slice(0, 200);
  };
  const etags = new Map();
  // Modes of the files the most recent fetchFiles call fetched, for that sha only.
  let lastModes = { sha: null, modes: {} };

  async function request(method, url, { headers = {}, body, allow = [] } = {}) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'factory-edge-deployer', ...headers },
        body,
      });
    } catch (e) {
      throw new Error(`GitHub ${method} failed: ${redact(e)}`);
    }
    if (res.ok || allow.includes(res.status)) return res;
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub ${method} ${new URL(url).pathname} ${res.status}: ${redact(text)}`);
  }

  async function compare(a, b) {
    const res = await request('GET', `${API}/repos/${repo}/compare/${encodeURIComponent(a)}...${encodeURIComponent(b)}`);
    const { status } = await res.json();
    return status === 'ahead' || status === 'identical';
  }

  return {
    async latestDeployments(environment) {
      const headers = etags.has(environment) ? { 'If-None-Match': etags.get(environment) } : {};
      const url = `${API}/repos/${repo}/deployments?environment=${encodeURIComponent(environment)}&per_page=5`;
      const res = await request('GET', url, { headers, allow: [304] });
      if (res.status === 304) return { changed: false };
      const list = await res.json();
      const etag = res.headers.get('etag');
      if (etag) etags.set(environment, etag);
      return { changed: true, list };
    },

    isOnDefault: (sha) => compare(sha, branch),
    isAncestor: (a, b) => compare(a, b),

    async fetchFiles(sha, isManaged) {
      const res = await request('GET', `${API}/repos/${repo}/git/trees/${encodeURIComponent(sha)}?recursive=1`);
      const { tree, truncated } = await res.json();
      // A partial tree would read as missing files, so it is an error.
      if (truncated || !Array.isArray(tree)) throw new Error('GitHub tree is truncated or malformed');
      const files = {};
      const modes = {};
      let first = true;
      for (const entry of tree) {
        if (entry?.type !== 'blob') continue;
        if (oddPath(entry.path)) {
          log(`skipped odd tree path ${JSON.stringify(entry.path)}`);
          continue;
        }
        if (!isManaged(entry.path)) continue;
        if (!first) await sleep(100);
        first = false;
        const url = `${RAW}/${repo}/${encodeURIComponent(sha)}/${entry.path.split('/').map(encodeURIComponent).join('/')}`;
        files[entry.path] = await (await request('GET', url, { headers: { Accept: 'application/vnd.github.raw' } })).text();
        if (entry.mode === '100755' || entry.mode === '100644') modes[entry.path] = entry.mode;
      }
      lastModes = { sha, modes };
      return files;
    },

    // No network: the modes recorded by the last fetchFiles call, only if it was for this sha.
    fileModes: async (sha) => (lastModes.sha === sha ? { ...lastModes.modes } : {}),

    async createDeployment(body) {
      const res = await request('POST', `${API}/repos/${repo}/deployments`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.json();
    },

    async postStatus(id, { state, description }) {
      if (!Number.isInteger(id)) throw new Error('deployment id must be a whole number');
      await request('POST', `${API}/repos/${repo}/deployments/${id}/statuses`, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state, description }),
      });
    },
  };
}
