import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

function userDataDir() {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH;
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca');
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'orca');
  }
  return path.join(os.homedir(), '.config', 'orca');
}

/**
 * Read-only client for Orca's local runtime unix socket.
 * Uses newline-delimited JSON { id, authToken, method, params } (same protocol as the `orca` CLI).
 * Never sends any mutating method; every caller in this plugin only invokes read methods.
 */
export class RuntimeRpc {
  constructor(dir = userDataDir()) {
    this.dir = dir;
    this.cachedEndpoint = null;
    this.cachedToken = null;
  }

  #readCredentials() {
    const raw = fs.readFileSync(path.join(this.dir, 'orca-runtime.json'), 'utf8');
    const meta = JSON.parse(raw);
    const transports = Array.isArray(meta.transports) ? meta.transports : [];
    const unix = transports.find((t) => t && t.kind === 'unix' && t.endpoint);
    const endpoint = unix ? unix.endpoint : null;
    const authToken = meta.authToken || null;
    if (!endpoint || !authToken) return null;
    this.cachedEndpoint = endpoint;
    this.cachedToken = authToken;
    return { endpoint, authToken };
  }

  async call(method, params = {}, timeoutMs = 2500) {
    let creds = { endpoint: this.cachedEndpoint, authToken: this.cachedToken };
    if (!creds.endpoint || !creds.authToken) creds = this.#readCredentials();
    if (!creds) return null;

    try {
      return await this.#roundTrip(method, params, creds, timeoutMs);
    } catch {
      // Credentials/socket path may have changed after an Orca restart; retry once with fresh file.
      this.cachedEndpoint = null;
      this.cachedToken = null;
      try {
        const fresh = this.#readCredentials();
        if (!fresh) return null;
        return await this.#roundTrip(method, params, fresh, timeoutMs);
      } catch {
        return null;
      }
    }
  }

  #roundTrip(method, params, creds, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const socket = net.createConnection(creds.endpoint);
      socket.setEncoding('utf8');
      let buf = '';
      let settled = false;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };

      const timer = setTimeout(() => finish(new Error('rpc timeout')), timeoutMs);

      socket.on('connect', () => {
        socket.write(JSON.stringify({ id, authToken: creds.authToken, method, params }) + '\n');
      });

      socket.on('data', (chunk) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1 && !settled) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) {
            try {
              const msg = JSON.parse(line);
              if (msg && msg.id === id) {
                if (msg.ok === false || (msg.error && msg.error.code)) {
                  const err = new Error(msg.error?.message || 'rpc error');
                  err.code = msg.error?.code;
                  finish(err);
                } else {
                  finish(null, msg.result !== undefined ? msg.result : msg);
                }
                return;
              }
            } catch {
              // Ignore non-JSON lines from server noise.
            }
          }
          nl = buf.indexOf('\n');
        }
      });

      socket.on('error', (err) => finish(err));
      socket.on('close', () => finish(new Error('socket closed before response')));
    });
  }
}
