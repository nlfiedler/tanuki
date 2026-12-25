//
// Copyright (c) 2026 Nathan Fiedler
//
import http from 'node:http';
import { type AddressInfo } from 'node:net';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from 'bun:test';
import express from 'express';
// prepare the test environment as early as possible
import 'tanuki/test/env.ts';
import { EnvSettingsRepository } from 'tanuki/server/data/repositories/env-settings-repository.ts';
import { NamazuBlobRepository } from 'tanuki/server/data/repositories/namazu-blob-repository.ts';
import { createBlobProxyRouter } from 'tanuki/server/preso/routes/blob-proxy.ts';

const CONTENT = 'abcdefghijklmnopqrstuvwxyz';
const CACHEABLE = 'private, max-age=31536000, immutable';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function stop(server: http.Server): void {
  server.close();
  server.closeAllConnections();
}

function makeProxy(namazuUrl: string): http.Server {
  const settingsRepository = new EnvSettingsRepository();
  settingsRepository.set('NAMAZU_URL', namazuUrl);
  const app = express();
  app.use(
    '/assets',
    createBlobProxyRouter(new NamazuBlobRepository({ settingsRepository }))
  );
  return http.createServer(app);
}

describe('blob proxy', function () {
  let handler: Handler;
  let requests: http.IncomingMessage[] = [];
  let base: string;
  const upstream = http.createServer((req, res) => {
    requests.push(req);
    handler(req, res);
  });
  let proxy: http.Server;

  beforeAll(async function () {
    proxy = makeProxy(await listen(upstream));
    base = await listen(proxy);
  });

  afterAll(function () {
    stop(proxy);
    stop(upstream);
  });

  beforeEach(function () {
    requests = [];
    handler = (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': CONTENT.length,
        ETag: '"tag"',
        'X-Internal': 'secret'
      });
      res.end(CONTENT);
    };
  });

  test('serves a thumbnail with long-term caching', async function () {
    const res = await fetch(`${base}/assets/thumbnail/960/640/abc-_1==`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(CONTENT);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('content-length')).toBe(String(CONTENT.length));
    expect(res.headers.get('etag')).toBe('"tag"');
    expect(res.headers.get('cache-control')).toBe(CACHEABLE);
    expect(res.headers.get('x-internal')).toBeNull();
    expect(requests[0]!.url).toBe('/thumbnail/960/640/abc-_1==');
  });

  test('serves previews by width or height', async function () {
    await fetch(`${base}/assets/preview/abc?width=300`);
    await fetch(`${base}/assets/preview/abc?height=320`);
    expect(requests.map((r) => r.url)).toEqual([
      '/preview/abc?width=300',
      '/preview/abc?height=320'
    ]);
  });

  test('passes along the attachment parameter', async function () {
    handler = (_req, res) => {
      res.setHeader('Content-Disposition', 'attachment; filename="a.jpg"');
      res.end(CONTENT);
    };
    const res = await fetch(`${base}/assets/raw/abc?attachment=yes&other=1`);
    expect(requests[0]!.url).toBe('/assets/abc?attachment=yes');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="a.jpg"'
    );
  });

  test('supports range requests', async function () {
    handler = (_req, res) => {
      res.writeHead(206, {
        'Accept-Ranges': 'bytes',
        'Content-Length': 4,
        'Content-Range': 'bytes 2-5/26'
      });
      res.end(CONTENT.slice(2, 6));
    };
    const res = await fetch(`${base}/assets/raw/abc`, {
      headers: { Range: 'bytes=2-5', 'If-Range': '"tag"', Cookie: 'a=b' }
    });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe('cdef');
    expect(res.headers.get('content-range')).toBe('bytes 2-5/26');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(requests[0]!.headers.range).toBe('bytes=2-5');
    expect(requests[0]!.headers['if-range']).toBe('"tag"');
    expect(requests[0]!.headers.cookie).toBeUndefined();
  });

  test('passes along an unsatisfiable range without caching', async function () {
    handler = (_req, res) => {
      res.writeHead(416, { 'Content-Range': 'bytes */26' });
      res.end();
    };
    const res = await fetch(`${base}/assets/raw/abc`, {
      headers: { Range: 'bytes=100-' }
    });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */26');
    expect(res.headers.get('cache-control')).toBeNull();
  });

  test('supports conditional requests', async function () {
    handler = (_req, res) => {
      res.writeHead(304);
      res.end();
    };
    const res = await fetch(`${base}/assets/thumbnail/10/10/abc`, {
      headers: { 'If-None-Match': '"tag"' }
    });
    expect(res.status).toBe(304);
    expect(res.headers.get('cache-control')).toBe(CACHEABLE);
    expect(requests[0]!.headers['if-none-match']).toBe('"tag"');
  });

  test('supports HEAD requests', async function () {
    const res = await fetch(`${base}/assets/raw/abc`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(CONTENT.length));
    expect(await res.text()).toBe('');
    expect(requests[0]!.method).toBe('HEAD');
  });

  test.each([
    '/assets/raw/..%2Fmetadata%2Fabc',
    '/assets/raw/abc%3Fx=1',
    '/assets/thumbnail/0/10/abc',
    '/assets/thumbnail/10/99999/abc',
    '/assets/preview/abc',
    '/assets/preview/abc?width=1&height=1',
    '/assets/preview/abc?width=big'
  ])('rejects %s without contacting the blob store', async function (path) {
    const res = await fetch(base + path);
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  test.each([404, 500])('handles a %d response', async function (status) {
    handler = (_req, res) => {
      res.writeHead(status);
      res.end();
    };
    const image = await fetch(`${base}/assets/thumbnail/10/10/abc`, {
      redirect: 'manual'
    });
    expect(image.status).toBe(302);
    expect(image.headers.get('location')).toBe('/placeholder.svg');
    expect(image.headers.get('cache-control')).toBe('no-store');
    const raw = await fetch(`${base}/assets/raw/abc`);
    expect(raw.status).toBe(status === 404 ? 404 : 502);
    expect(raw.headers.get('cache-control')).toBe('no-store');
  });

  test('responds with 502 if the blob store is down', async function () {
    const dead = http.createServer();
    const deadUrl = await listen(dead);
    stop(dead);
    const server = makeProxy(deadUrl);
    const url = await listen(server);
    try {
      const res = await fetch(`${url}/assets/raw/abc`);
      expect(res.status).toBe(502);
    } finally {
      stop(server);
    }
  });

  test('streams, and cancels upstream when the client leaves', async function () {
    // the upstream response never finishes, so receiving anything at all
    // shows that the proxy is not buffering
    const upstreamClosed = new Promise<void>((resolve) => {
      handler = (_req, res) => {
        res.on('close', resolve);
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.write(CONTENT);
      };
    });
    const controller = new AbortController();
    const res = await fetch(`${base}/assets/raw/abc`, {
      signal: controller.signal
    });
    const chunk = await res.body!.getReader().read();
    expect(new TextDecoder().decode(chunk.value)).toBe(CONTENT);
    controller.abort();
    await upstreamClosed;
  });
});
