// Checks a GitHub Deployment record against the six contract rules. Anything unclear is refused.

const SHA40 = /^[0-9a-f]{40}$/;
const KINDS = ['promote', 'rollback', 'accept_drift'];

const refuse = (rule) => ({ ok: false, rule });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isNewer(deployment, lastHandled) {
  const t = typeof deployment.created_at === 'string' ? Date.parse(deployment.created_at) : NaN;
  if (Number.isNaN(t) || typeof deployment.id !== 'number') return false;
  if (lastHandled === null || lastHandled === undefined) return true;
  const last = typeof lastHandled.created_at === 'string' ? Date.parse(lastHandled.created_at) : NaN;
  if (Number.isNaN(last) || typeof lastHandled.id !== 'number') return false;
  return t > last || (t === last && deployment.id > lastHandled.id);
}

export async function checkPointer({ deployment, settings, state, owner, isOnDefault, isAncestor }) {
  // Rule 1: environment and payload.
  const p = deployment?.payload;
  if (
    deployment?.environment !== `${settings.project}/${settings.env}` ||
    !isObject(p) ||
    p.factory !== 1 ||
    p.project !== settings.project ||
    p.env !== settings.env ||
    !KINDS.includes(p.kind) ||
    !(p.previous === null || (typeof p.previous === 'string' && SHA40.test(p.previous)))
  ) {
    return refuse(1);
  }

  // Rule 2: created by the repo owner.
  const login = deployment.creator?.login;
  if (typeof login !== 'string' || typeof owner !== 'string' || login.toLowerCase() !== owner.toLowerCase()) {
    return refuse(2);
  }

  // Rule 3: full lowercase sha, on the default branch.
  const sha = deployment.ref;
  if (typeof sha !== 'string' || !SHA40.test(sha)) return refuse(3);
  try {
    if ((await isOnDefault(sha)) !== true) return refuse(3);
  } catch {
    return refuse(3);
  }

  // Rule 4: newer than the last handled record, by created_at then id.
  if (!isNewer(deployment, state.lastHandled)) return refuse(4);

  // Rule 5: direction.
  const current = state.current ?? null;
  if (p.kind === 'promote' && current !== null) {
    if (current === sha) return refuse(5);
    try {
      if ((await isAncestor(current, sha)) !== true) return refuse(5);
    } catch {
      return refuse(5);
    }
  } else if (p.kind === 'accept_drift' && sha !== current) {
    // No deploy yet (no current sha and no manifest): the first deploy may accept drift.
    const firstDeploy = current === null && (state.manifest ?? null) === null;
    if (!firstDeploy) return refuse(5);
  }

  // Rule 6: a failed sha only comes back by rollback.
  if (p.kind !== 'rollback' && (state.failed ?? []).includes(sha)) return refuse(6);

  return { ok: true, kind: p.kind, sha };
}
