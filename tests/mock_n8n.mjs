// A mock of the two n8n public API calls the CLI uses, for tests. It speaks the documented shape:
//   GET /api/v1/workflows   and   GET /api/v1/executions
// with X-N8N-API-KEY, cursor paging ({data, nextCursor}), startedAfter / startedBefore, includeData,
// 429 + Retry-After, and a {message} error body. It records every request so tests can prove
// that only GETs were made and that the key never went anywhere it should not.
import http from 'node:http';

const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const dec = (s) => { try { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return null; } };

/**
 * options:
 *   apiKey, executions (any order), workflows
 *   honorDateFilters (default true)  : apply startedAfter / startedBefore on the server
 *   rateLimitFirst (default 0)       : answer the first N execution requests with 429 and Retry-After: 0
 *   overlap (default 0)              : repeat the last K items of the previous page at the top of the next page
 *   redirectTo                       : answer every request with a 302 to this URL
 *   loopCursor                       : always return the same nextCursor
 *   alwaysStatus                     : answer every request with this status and a {message}
 */
export function startMock(options) {
  const o = { honorDateFilters: true, rateLimitFirst: 0, overlap: 0, ...options };
  const log = [];
  let execRequests = 0;
  const byIdDesc = [...o.executions].sort((a, b) => Number(b.id) - Number(a.id));
  const wfSorted = [...o.workflows].sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const entry = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), keyHeader: req.headers['x-n8n-api-key'] ?? null, hasBody: false };
    log.push(entry);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    req.on('data', () => { entry.hasBody = true; });
    if (req.method !== 'GET') return send(405, { message: 'method not allowed' });
    if (o.redirectTo) return send(302, { message: 'moved' }, { Location: o.redirectTo });
    if (o.alwaysStatus) return send(o.alwaysStatus, { message: 'forced failure for the test' });
    if (entry.keyHeader !== o.apiKey) return send(401, { message: 'unauthorized' });

    const pageSize = Math.min(250, Math.max(1, Number(u.searchParams.get('limit')) || 100));
    const cursor = u.searchParams.get('cursor');
    const offset = cursor ? (dec(cursor)?.offset ?? 0) : 0;

    if (u.pathname === '/api/v1/workflows') {
      const slice = wfSorted.slice(offset, offset + pageSize);
      const next = offset + pageSize < wfSorted.length ? enc({ offset: offset + pageSize }) : null;
      return send(200, { data: slice, nextCursor: next });
    }
    if (u.pathname === '/api/v1/executions') {
      execRequests++;
      if (execRequests <= o.rateLimitFirst) return send(429, { message: 'too many requests' }, { 'Retry-After': '0' });
      let list = byIdDesc;
      if (o.honorDateFilters) {
        const a = u.searchParams.get('startedAfter');
        const b = u.searchParams.get('startedBefore');
        if (a) list = list.filter((x) => Date.parse(x.startedAt) >= Date.parse(a));
        if (b) list = list.filter((x) => Date.parse(x.startedAt) < Date.parse(b));
      }
      const start = Math.max(0, offset - (offset > 0 ? o.overlap : 0));
      let slice = list.slice(start, offset + pageSize);
      if (u.searchParams.get('includeData') !== 'true') slice = slice.map(({ data, workflowData, ...rest }) => rest);
      let next = offset + pageSize < list.length ? enc({ offset: offset + pageSize }) : null;
      if (o.loopCursor) next = enc({ offset: 0, loop: true });
      return send(200, { data: slice, nextCursor: next });
    }
    return send(404, { message: 'not found' });
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({ server, port, url: `http://127.0.0.1:${port}`, log, close: () => new Promise((r) => server.close(r)), get execRequests() { return execRequests; } });
  }));
}
