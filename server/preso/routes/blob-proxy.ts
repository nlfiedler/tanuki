//
// Copyright (c) 2026 Nathan Fiedler
//
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import type { Request, Response } from 'express';
import logger from 'tanuki/server/logger.ts';
import { parsePositiveInt } from 'tanuki/server/preso/routes/render-helpers.ts';

// Asset identifiers are base64url (older ones may carry base64 padding).
// Anything else is refused so that a crafted identifier (e.g. an encoded `../`)
// cannot reach other endpoints of the blob store.
const ASSET_ID = /^[\w-]+=*$/;

// Request headers that are meaningful to the blob store.
const REQUEST_HEADERS = [
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since'
];

// Response headers that are passed back to the browser.
const RESPONSE_HEADERS = [
  'accept-ranges',
  'content-disposition',
  'content-length',
  'content-range',
  'content-type',
  'etag',
  'last-modified'
];

// The bytes for a given asset identifier never change, so there is no reason
// for the browser to ask again. Not `public`, as these are personal files.
const CACHE_CONTROL = 'private, max-age=31536000, immutable';

/**
 * The upstream source of remote assets.
 */
interface RemoteBlobs {
  remoteAssetUrl(assetId: string): string;
  remoteThumbnailUrl(assetId: string, width: number, height: number): string;
  remotePreviewUrl(assetId: string): string;
}

/**
 * Create a router that streams assets, thumbnails, and previews from a remote
 * blob store, such that the browser only ever needs to reach this server. The
 * paths match those that serve the local blob store. This intentionally makes
 * no database queries, as a single page may request dozens of images.
 *
 * @param blobs - produces the URLs for the remote blob store.
 * @returns router to be mounted at `/assets`.
 */
function createBlobProxyRouter(blobs: RemoteBlobs): express.Router {
  const router = express.Router();

  router.param('id', function (_req, res, next, id) {
    if (ASSET_ID.test(id)) {
      next();
    } else {
      res.status(400).send('invalid asset identifier');
    }
  });

  router.get('/raw/:id', async function (req, res) {
    const url = new URL(blobs.remoteAssetUrl(req.params.id));
    copyQuery(req, url, ['attachment']);
    await proxyBlob(req, res, url);
  });

  router.get('/thumbnail/:w/:h/:id', async function (req, res) {
    const width = parsePositiveInt(req.params.w);
    const height = parsePositiveInt(req.params.h);
    if (width === null || height === null) {
      res.status(400).send('width and height must be positive integers');
      return;
    }
    const url = new URL(blobs.remoteThumbnailUrl(req.params.id, width, height));
    await proxyBlob(req, res, url, '/placeholder.svg');
  });

  router.get('/preview/:id', async function (req, res) {
    const hasWidth = Boolean(req.query.width);
    const name = hasWidth ? 'width' : 'height';
    const size = req.query[name];
    if (
      typeof size !== 'string' ||
      hasWidth === Boolean(req.query.height) ||
      parsePositiveInt(size) === null
    ) {
      res
        .status(400)
        .send('exactly one of width or height is required, as an integer');
      return;
    }
    const url = new URL(blobs.remotePreviewUrl(req.params.id));
    url.searchParams.set(name, size);
    await proxyBlob(req, res, url, '/placeholder.svg');
  });

  return router;
}

function copyQuery(req: Request, url: URL, names: string[]): void {
  for (const name of names) {
    const value = req.query[name];
    if (typeof value === 'string') url.searchParams.set(name, value);
  }
}

/**
 * Stream the response for the given URL back to the client.
 *
 * @param fallback - if given, redirect here when the blob cannot be retrieved.
 */
async function proxyBlob(
  req: Request,
  res: Response,
  url: URL,
  fallback?: string
): Promise<void> {
  // stop the upstream transfer as soon as the browser loses interest, such as
  // when changing pages or seeking within a video
  const controller = new AbortController();
  res.on('close', () => controller.abort());

  // the content is already compressed, and content-length must remain accurate
  const headers = new Headers({ 'Accept-Encoding': 'identity' });
  for (const name of REQUEST_HEADERS) {
    const value = req.get(name);
    if (value) headers.set(name, value);
  }

  try {
    const upstream = await fetch(url.href, {
      method: req.method,
      headers,
      signal: controller.signal,
      // a paused video can leave the connection idle for a long time
      timeout: false
    } as RequestInit);
    const isUsable = upstream.ok || upstream.status === 304;
    if (!isUsable && upstream.status !== 416) {
      await upstream.body?.cancel();
      logger.warn(`blob store returned ${upstream.status} for ${url.pathname}`);
      sendFailure(res, upstream.status === 404 ? 404 : 502, fallback);
      return;
    }

    res.status(upstream.status);
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    if (isUsable) res.setHeader('Cache-Control', CACHE_CONTROL);
    if (req.method === 'HEAD' || upstream.body === null) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(upstream.body as any), res);
  } catch (error: any) {
    // the browser going away is routine and there is no one left to respond to
    if (controller.signal.aborted) return;
    logger.error(`blob store request failed for ${url.pathname}:`, error);
    if (res.headersSent) {
      res.destroy();
    } else {
      sendFailure(res, 502, fallback);
    }
  }
}

function sendFailure(res: Response, status: number, fallback?: string): void {
  // failures may be temporary, do not let the browser hold on to them
  res.setHeader('Cache-Control', 'no-store');
  if (fallback) {
    res.redirect(fallback);
  } else {
    res.sendStatus(status);
  }
}

export { createBlobProxyRouter };
