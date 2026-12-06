// Layer 2 state files: parse the declared HA settings and compare them with live values.
// Pure: no I/O. Files are JSON text (valid YAML 1.2), so no YAML parser is needed.

const TOP_KEYS = ['helpers', 'energy', 'dashboards'];
const ID_RE = /^[a-z0-9_]+$/;
const URL_PATH_RE = /^[a-z0-9_]+-[a-z0-9_-]+$/;
const ENERGY_KEYS = ['energy_sources', 'device_consumption', 'device_consumption_water', 'device_consumption_gas'];
const DASHBOARD_FIELDS = ['title', 'icon', 'show_in_sidebar', 'require_admin', 'config'];
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const HELPER_FIELDS = {
  input_boolean: ['name', 'icon', 'initial'],
  input_number: ['name', 'icon', 'min', 'max', 'step', 'mode', 'unit_of_measurement', 'initial'],
  input_text: ['name', 'icon', 'min', 'max', 'mode', 'pattern', 'initial'],
  input_select: ['name', 'icon', 'options', 'initial'],
  input_datetime: ['name', 'icon', 'has_date', 'has_time', 'initial'],
  input_button: ['name', 'icon'],
  counter: ['name', 'icon', 'initial', 'step', 'minimum', 'maximum', 'restore'],
  timer: ['name', 'icon', 'duration', 'restore'],
  schedule: ['name', 'icon', ...WEEKDAYS],
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.hasOwn(o, k);

function collectFile(path, text, out, err) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    err(path, 'is not valid JSON');
    return;
  }
  if (!isObject(doc)) {
    err(path, 'top level must be an object');
    return;
  }
  for (const top of Object.keys(doc)) {
    if (!TOP_KEYS.includes(top)) err(path, 'has an unknown top-level key');
  }
  const add = (key, kind, id, field, value) => out.push({ key, path, kind, id, field, value });

  if (has(doc, 'helpers')) {
    if (!isObject(doc.helpers)) err(path, 'helpers must be an object');
    else {
      for (const [domain, helpers] of Object.entries(doc.helpers)) {
        if (!has(HELPER_FIELDS, domain)) { err(path, 'has an unknown helper domain'); continue; }
        if (!isObject(helpers)) { err(path, 'a helper domain must be an object'); continue; }
        for (const [id, fields] of Object.entries(helpers)) {
          if (!ID_RE.test(id)) { err(path, 'has a helper id that breaks ^[a-z0-9_]+$'); continue; }
          if (!isObject(fields)) { err(path, 'a helper must be an object of fields'); continue; }
          for (const [field, value] of Object.entries(fields)) {
            if (!HELPER_FIELDS[domain].includes(field)) { err(path, 'has an unknown helper field for its domain'); continue; }
            add('helper:' + domain + '.' + id + '.' + field, 'helper', domain + '.' + id, field, value);
          }
        }
      }
    }
  }

  if (has(doc, 'energy')) {
    if (!isObject(doc.energy)) err(path, 'energy must be an object');
    else {
      for (const [name, value] of Object.entries(doc.energy)) {
        if (!ENERGY_KEYS.includes(name)) { err(path, 'has an unknown energy key'); continue; }
        add('energy:' + name, 'energy', name, name, value);
      }
    }
  }

  if (has(doc, 'dashboards')) {
    if (!isObject(doc.dashboards)) err(path, 'dashboards must be an object');
    else {
      for (const [urlPath, fields] of Object.entries(doc.dashboards)) {
        if (urlPath !== 'lovelace' && !URL_PATH_RE.test(urlPath)) { err(path, 'has a dashboard url_path that is not lovelace or a hyphenated slug'); continue; }
        if (!isObject(fields)) { err(path, 'a dashboard must be an object of fields'); continue; }
        const allowed = urlPath === 'lovelace' ? ['config'] : DASHBOARD_FIELDS;
        for (const [field, value] of Object.entries(fields)) {
          if (!allowed.includes(field)) { err(path, 'has an unknown dashboard field'); continue; }
          add('dashboard:' + urlPath + '.' + field, 'dashboard', urlPath, field, value);
        }
      }
    }
  }
}

// files: repo path -> text. Returns { ok: true, keys } or { ok: false, errors }.
// Errors name the repo path and the rule broken, never a declared value.
export function parseStateFiles(files) {
  const errors = [];
  const all = [];
  for (const path of Object.keys(files).sort()) {
    collectFile(path, files[path], all, (p, rule) => errors.push(p + ': ' + rule));
  }
  const seen = new Map();
  for (const k of all) {
    if (seen.has(k.key)) errors.push(seen.get(k.key) + ' and ' + k.path + ': declare the same key');
    else seen.set(k.key, k.path);
  }
  if (errors.length > 0) return { ok: false, errors };
  const keys = [...all].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: true, keys };
}

// Deep equality: object key order ignored, array order counts, no coercion.
export function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => has(b, k) && sameValue(a[k], b[k]));
}

// keys: from parseStateFiles. live: key string -> value (or undefined when absent).
// Returns the key objects whose live value differs from the declared one, in input order.
export function changedKeys(keys, live) {
  return keys.filter((k) => !sameValue(k.value, has(live, k.key) ? live[k.key] : undefined));
}
