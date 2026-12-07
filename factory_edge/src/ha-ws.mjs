// Home Assistant websocket client for the add-on, through the Supervisor proxy.
// One call at a time, lazy connect, reconnect after any close, error or timeout.
// Errors and log lines carry only the message type and HA's error code: never the token, never field values.

export function makeHaWs({ WebSocket, token, url = 'ws://supervisor/core/websocket', timeoutMs = 30000, log = () => {} }) {
  if (typeof token !== 'string' || token === '') throw new Error('ha ws token is required');

  const say = (line) => log(String(line).split(token).join('[redacted]'));
  const fail = (message, code, fromHa = false) => Object.assign(new Error(message), fromHa ? { code, fromHa: true } : { code });

  let conn = null;
  let chain = Promise.resolve();

  function open() {
    const c = { sock: null, state: 'connecting', nextId: 1, dead: false, onReady: null, onAuthFail: null, onReply: null, onDead: null };
    const drop = () => {
      if (c.dead) return;
      c.dead = true;
      if (conn === c) conn = null;
      c.onDead?.();
    };
    c.drop = drop;
    c.sock = new WebSocket(url);
    c.sock.addEventListener('message', (event) => {
      if (c.dead) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (c.state === 'connecting' && msg?.type === 'auth_required') {
        c.state = 'authing';
        c.sock.send(JSON.stringify({ type: 'auth', access_token: token }));
      } else if (c.state === 'authing' && msg?.type === 'auth_ok') {
        c.state = 'ready';
        c.onReady?.();
      } else if (c.state === 'authing' && msg?.type === 'auth_invalid') {
        c.onAuthFail?.();
      } else if (c.state === 'ready') {
        c.onReply?.(msg);
      }
    });
    c.sock.addEventListener('close', drop);
    c.sock.addEventListener('error', drop);
    return c;
  }

  function discard(c) {
    if (c.dead) return;
    c.dead = true;
    if (conn === c) conn = null;
    try {
      c.sock.close();
    } catch {
      // already closing
    }
  }

  function run(type, fields) {
    return new Promise((resolve, reject) => {
      let c;
      let timer;
      let done = false;
      const settle = (fn, value, drop) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (c) {
          c.onReady = c.onAuthFail = c.onReply = c.onDead = null;
          if (drop) discard(c);
        }
        fn(value);
      };
      const failCall = (code, drop, fromHa = false) => {
        say(`ha ws ${type} failed: ${code}`);
        settle(reject, fail(`ha ws ${type} failed: ${code}`, code, fromHa), drop);
      };

      timer = setTimeout(() => failCall('timeout', true), timeoutMs);
      try {
        c = conn ?? (conn = open());
        const id = c.nextId++;
        const send = () => {
          c.onReply = (msg) => {
            if (msg?.type !== 'result' || msg.id !== id) return;
            if (msg.success === true) {
              say(`ha ws ${type} ok`);
              settle(resolve, msg.result);
            } else {
              const code = typeof msg.error?.code === 'string' ? msg.error.code : 'unknown';
              failCall(code, false, true);
            }
          };
          c.sock.send(JSON.stringify({ ...fields, id, type }));
        };
        c.onDead = () => failCall('closed', false);
        c.onAuthFail = () => {
          say('ha ws auth failed');
          settle(reject, fail('ha ws auth failed', 'auth_invalid'), true);
        };
        if (c.state === 'ready') send();
        else c.onReady = send;
      } catch {
        failCall('closed', true);
      }
    });
  }

  return {
    call(type, fields = {}) {
      const result = chain.then(() => run(type, fields));
      chain = result.catch(() => {});
      return result;
    },
    close() {
      if (!conn) return;
      const c = conn;
      conn = null;
      c.dead = true;
      c.sock.close();
    },
  };
}
