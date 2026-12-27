// One JSON POST with node:http/https (no fetch: it is experimental and warns on Node 18, and the
// warning would land in the middle of Claude Code's screen). Redirects are never followed: the
// 3xx status is returned as is. Resolves to the HTTP status, or null on network error / timeout.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export function postJson(url, headers, body, timeoutMs) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(v);
      }
    };
    const req = send(
      u,
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': data.length } },
      (res) => {
        res.resume();
        res.on('end', () => finish(res.statusCode));
        res.on('error', () => finish(null));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);
    req.on('error', () => finish(null));
    req.end(data);
  });
}

/**
 * Like postJson, but also reads a small JSON answer (at most 16 KiB). Resolves to {status, json}
 * (json null when the body is not JSON), or {status: null, json: null} on network error / timeout.
 */
export function postForJson(url, body, timeoutMs, headers = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(v);
      }
    };
    const req = send(u, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= 16384) chunks.push(c);
      });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {}
        finish({ status: res.statusCode, json });
      });
      res.on('error', () => finish({ status: null, json: null }));
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish({ status: null, json: null });
    }, timeoutMs);
    req.on('error', () => finish({ status: null, json: null }));
    req.end(data);
  });
}
