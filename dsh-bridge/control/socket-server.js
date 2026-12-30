// Local-only control channel: Unix domain socket + per-apply token file +
// append-only audit log. Requests and responses are one NDJSON line each.
// See references/spec.md §8 and §11.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { dispatchAction, isKnownAction } from './actions.js';

const MAX_REQUEST_LINE_BYTES = 1024 * 1024;

export function startControlServer(ctx, { stateDir } = {}) {
  const safeLog = (...args) => {
    try {
      const warn = ctx?.logger?.warn ?? ctx?.logger?.error ?? console.warn;
      warn.call(ctx?.logger ?? console, '[agent-monitor-control]', ...args);
    } catch {
      // Logging must never crash the host.
    }
  };

  const noopServer = { close() {} };
  if (typeof stateDir !== 'string' || stateDir.length === 0) {
    safeLog('control server not started: missing stateDir');
    return noopServer;
  }

  const tokenPath = path.join(stateDir, 'control-token');
  const socketPath = path.join(stateDir, 'control.sock');
  const auditPath = path.join(stateDir, 'control-audit.log');

  let token;
  let tmpTokenPath = null;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    token = randomBytes(32).toString('hex');
    tmpTokenPath = path.join(
      stateDir,
      `.control-token.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    fs.writeFileSync(tmpTokenPath, token, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpTokenPath, 0o600);
    } catch {
      // best effort: some filesystems do not support chmod
    }
    fs.renameSync(tmpTokenPath, tokenPath);
    tmpTokenPath = null;
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // best effort
    }
  } catch (err) {
    if (tmpTokenPath) {
      try {
        fs.unlinkSync(tmpTokenPath);
      } catch {
        // ignore
      }
    }
    safeLog('failed to write control token', err);
    return noopServer;
  }

  const expectedToken = Buffer.from(token, 'utf8');

  function isAuthorized(candidate) {
    if (typeof candidate !== 'string') return false;
    const actual = Buffer.from(candidate, 'utf8');
    if (actual.length !== expectedToken.length) return false;
    try {
      return timingSafeEqual(actual, expectedToken);
    } catch {
      return false;
    }
  }

  function writeAudit({ action, ok, errorCode }) {
    try {
      const entry = {
        at: Date.now(),
        action: isKnownAction(action) ? action : null,
        ok: ok === true,
      };
      if (typeof errorCode === 'string' && errorCode.length > 0) entry.errorCode = errorCode;
      fs.appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch (err) {
      safeLog('failed to append control audit log', err);
    }
  }

  const sockets = new Set();
  let closed = false;
  let socketIno = null;

  function writeResponse(socket, payload) {
    try {
      if (!socket.destroyed) socket.end(`${JSON.stringify(payload)}\n`);
    } catch {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
  }

  async function handleLine(socket, line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeAudit({ action: null, ok: false, errorCode: 'INVALID_REQUEST' });
      writeResponse(socket, {
        id: null,
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Request is not valid JSON' },
      });
      return;
    }

    const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? (msg.id ?? null) : null;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      writeAudit({ action: null, ok: false, errorCode: 'INVALID_REQUEST' });
      writeResponse(socket, {
        id,
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Request must be a JSON object' },
      });
      return;
    }

    const action = typeof msg.action === 'string' ? msg.action : null;
    if (!isAuthorized(msg.token)) {
      writeAudit({ action, ok: false, errorCode: 'UNAUTHORIZED' });
      writeResponse(socket, {
        id,
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Invalid or missing control token' },
      });
      return;
    }

    if (action === null) {
      writeAudit({ action: null, ok: false, errorCode: 'INVALID_REQUEST' });
      writeResponse(socket, {
        id,
        ok: false,
        error: { code: 'INVALID_REQUEST', message: 'Request is missing an action' },
      });
      return;
    }

    try {
      const dispatched = await dispatchAction(ctx, action, msg.params);
      if (dispatched && dispatched.ok === true) {
        writeAudit({ action, ok: true });
        writeResponse(socket, { id, ok: true, result: dispatched.result });
        return;
      }
      const error =
        dispatched && dispatched.error && typeof dispatched.error === 'object'
          ? dispatched.error
          : { code: 'INTERNAL', message: 'Handler returned an invalid result' };
      const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : 'INTERNAL';
      const message = typeof error.message === 'string' ? error.message : 'Unknown error';
      writeAudit({ action, ok: false, errorCode: code });
      writeResponse(socket, { id, ok: false, error: { code, message } });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeAudit({ action, ok: false, errorCode: 'INTERNAL' });
      writeResponse(socket, { id, ok: false, error: { code: 'INTERNAL', message } });
    }
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    });

    let buffer = '';
    let handled = false;
    socket.setEncoding('utf8');

    const handleBuffer = (line) => {
      if (handled) return;
      handled = true;
      void handleLine(socket, line).catch((err) => {
        safeLog('unexpected control handler error', err);
        writeAudit({ action: null, ok: false, errorCode: 'INTERNAL' });
        writeResponse(socket, {
          id: null,
          ok: false,
          error: { code: 'INTERNAL', message: 'Internal control server error' },
        });
      });
    };

    socket.on('data', (chunk) => {
      if (handled) return;
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = '';
        handleBuffer(line);
        return;
      }
      if (Buffer.byteLength(buffer, 'utf8') > MAX_REQUEST_LINE_BYTES) {
        buffer = '';
        handled = true;
        writeAudit({ action: null, ok: false, errorCode: 'INVALID_REQUEST' });
        writeResponse(socket, {
          id: null,
          ok: false,
          error: { code: 'INVALID_REQUEST', message: 'Request line is too large' },
        });
      }
    });

    socket.on('end', () => {
      if (handled) return;
      const line = buffer.replace(/\r$/, '');
      buffer = '';
      if (line.length > 0) handleBuffer(line);
    });
  });

  try {
    try {
      fs.unlinkSync(socketPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') safeLog('failed to remove stale control socket', err);
    }
    server.on('error', (err) => {
      safeLog('control socket error', err);
    });
    server.listen(socketPath);
    try {
      fs.chmodSync(socketPath, 0o600);
      socketIno = fs.statSync(socketPath).ino;
    } catch {
      // bind may still be pending; chmod and record the inode on the listening event
    }
    server.on('listening', () => {
      try {
        fs.chmodSync(socketPath, 0o600);
        socketIno = fs.statSync(socketPath).ino;
      } catch {
        // best effort
      }
    });
  } catch (err) {
    safeLog('failed to open control socket', err);
    try {
      server.close();
    } catch {
      // ignore
    }
    return noopServer;
  }

  return {
    close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      // A newer instance may have replaced the path. Closing a listener unlinks its
      // path (libuv), which would break that instance, so leave the path and the
      // listener alone in that case.
      // shortcut: an orphaned listening fd leaks until process exit when a newer instance took the path; upgrade if DSH guarantees close-before-apply.
      let current = null;
      try {
        current = fs.statSync(socketPath).ino;
      } catch {
        // path already gone
      }
      if (current !== null && current !== socketIno) return;
      try {
        server.close();
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // ignore
      }
    },
  };
}
