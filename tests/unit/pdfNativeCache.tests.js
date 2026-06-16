/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, afterEach, test, expect, jest: jestGlobals} = require('@jest/globals');
const {Readable, Writable} = require('stream');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

jestGlobals.mock('../../Common/sources/logger', () => {
  const noop = () => {};
  return {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    shutdown: cb => cb && cb(),
    configureLogger: noop,
    getLogger: () => ({trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, addContext: noop}),
    getLoggerConfig: () => ({}),
    getInitialLoggerConfig: () => ({})
  };
});

const pdfNativeCache = require('../../DocService/sources/pdfNativeCache');
const utils = require('../../Common/sources/utils');

class MockResponse extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.statusCode = 200;
    this.chunks = [];
  }

  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  setHeader(name, value) {
    this.headers[name.toLowerCase()] = value;
  }

  status(code) {
    this.statusCode = code;
    return this;
  }

  sendStatus(code) {
    this.statusCode = code;
    this.end();
    return this;
  }

  body() {
    return Buffer.concat(this.chunks).toString();
  }
}

function mockRequest(headers) {
  const normalized = {};
  Object.keys(headers || {}).forEach(name => {
    normalized[name.toLowerCase()] = headers[name];
  });
  return {
    get(name) {
      return normalized[String(name).toLowerCase()];
    }
  };
}

describe('PDF native preview cache helpers', () => {
  let tempDir;

  afterEach(async () => {
    jestGlobals.restoreAllMocks();
    if (tempDir) {
      await fs.rm(tempDir, {recursive: true, force: true});
      tempDir = null;
    }
  });

  test('uses disabled built-in defaults when runtime native PDF cache config is absent', () => {
    const settings = pdfNativeCache.getSettings({
      getCfg() {
        return undefined;
      }
    });

    expect(settings.enabled).toBe(false);
    expect(settings.maxAgeMs).toBe(7200000);
    expect(settings.cacheControl).toBe('private, max-age=7200');
    expect(settings.cacheDir.endsWith('App_Data/pdf-native-cache')).toBe(true);
  });

  test('merges partial runtime native PDF cache config with defaults', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const settings = pdfNativeCache.getSettings({
      getCfg() {
        return {enabled: true, folderPath: tempDir};
      }
    });

    expect(settings.enabled).toBe(true);
    expect(settings.cacheDir).toBe(tempDir);
    expect(settings.cacheControl).toBe('private, max-age=7200');
  });

  test('normalizes signed OSS and S3 query parameters into a stable cache key', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const first = 'https://bucket.example/doc.pdf?Expires=1781521590&OSSAccessKeyId=key&Signature=one&response-content-disposition=inline&versionId=42';
    const second = 'https://bucket.example/doc.pdf?Signature=two&versionId=42&Expires=1781529936&OSSAccessKeyId=key2';

    const firstEntry = await pdfNativeCache.registerSourceUrl(tempDir, first, {maxAgeMs: 7200000, now: 1000});
    const secondEntry = await pdfNativeCache.registerSourceUrl(tempDir, second, {maxAgeMs: 7200000, now: 2000});

    expect(firstEntry.cacheKey).toBe(secondEntry.cacheKey);
    expect(secondEntry.normalizedSourceUrl).toBe('https://bucket.example/doc.pdf?versionId=42');
    expect(secondEntry.sourceUrl).toBe(second);
    expect(secondEntry.expiresAt).toBe(7201000);
  });

  test('extracts the real source URL from a downloadfile proxy URL', () => {
    const source = pdfNativeCache.extractSourceUrl(
      '/onlyoffice/downloadfile/doc?url=https%3A%2F%2Fbucket.example%2Fdoc.pdf%3FExpires%3D1781521590%26Signature%3Dabc&fileType=pdf',
      'https://ds.example/onlyoffice'
    );

    expect(source).toBe('https://bucket.example/doc.pdf?Expires=1781521590&Signature=abc');
  });

  test('rejects invalid register requests before caching a source URL', () => {
    expect(pdfNativeCache.resolveRegisterSource({
      documentUrl: 'https://bucket.example/doc.docx',
      fileType: 'docx'
    }, 'https://ds.example')).toMatchObject({error: true, statusCode: 415});

    expect(pdfNativeCache.resolveRegisterSource({
      fileType: 'pdf'
    }, 'https://ds.example')).toMatchObject({error: true, statusCode: 400, message: 'documentUrl is required'});

    expect(pdfNativeCache.resolveRegisterSource({
      documentUrl: '/downloadfile/doc-id?fileType=pdf',
      fileType: 'pdf'
    }, 'https://ds.example')).toMatchObject({error: true, statusCode: 400, message: 'source url is required'});

    expect(pdfNativeCache.resolveRegisterSource({
      documentUrl: '/downloadfile/doc-id?url=https%3A%2F%2Fbucket.example%2Fdoc.pdf%3FExpires%3D1781521590%26Signature%3Dabc',
      fileType: 'pdf'
    }, 'https://ds.example')).toMatchObject({
      sourceUrl: 'https://bucket.example/doc.pdf?Expires=1781521590&Signature=abc',
      sourceHostname: 'bucket.example'
    });
  });

  test('cache tokens bind the cache key and expiration', () => {
    const cacheKey = 'a'.repeat(64);
    const token = pdfNativeCache.createCacheToken(cacheKey, 2000, 'secret');

    expect(pdfNativeCache.verifyCacheToken(cacheKey, token, 'secret', 1000).ok).toBe(true);
    expect(pdfNativeCache.verifyCacheToken(cacheKey, token, 'wrong-secret', 1000).ok).toBe(false);
    expect(pdfNativeCache.verifyCacheToken(cacheKey, token, 'secret', 2000)).toEqual({ok: false, expired: true});
  });

  test('serves cached PDFs with byte ranges', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const cacheKey = 'b'.repeat(64);
    const metadata = {
      cacheKey,
      etag: `"${cacheKey}"`,
      lastModified: new Date(1000).toUTCString(),
      contentType: 'application/pdf'
    };
    await fs.writeFile(pdfNativeCache.getPdfPath(tempDir, cacheKey), '0123456789');

    const res = new MockResponse();
    await pdfNativeCache.serveCachedPdf(mockRequest({Range: 'bytes=2-5'}), res, tempDir, metadata, 'private, max-age=7200');

    expect(res.statusCode).toBe(206);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-range']).toBe('bytes 2-5/10');
    expect(res.headers['content-length']).toBe(4);
    expect(res.body()).toBe('2345');
  });

  test('populates the first cache miss and reuses the same file for later signed URLs', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const first = 'https://bucket.example/doc.pdf?Expires=1781521590&OSSAccessKeyId=key&Signature=one&versionId=42';
    const second = 'https://bucket.example/doc.pdf?Expires=1781529999&OSSAccessKeyId=key&Signature=two&versionId=42';
    const firstEntry = await pdfNativeCache.registerSourceUrl(tempDir, first, {maxAgeMs: 7200000, now: 1000});
    const downloadSpy = jestGlobals.spyOn(utils, 'downloadUrlPromise').mockResolvedValue({
      stream: Readable.from([Buffer.from('%PDF cached body')]),
      response: {
        headers: {
          'content-type': 'application/pdf',
          'last-modified': new Date(3000).toUTCString()
        }
      }
    });

    const populated = await pdfNativeCache.populateCache({}, tempDir, firstEntry, {
      timeout: {wholeCycle: '1s'},
      maxBytes: 1024
    });
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(pdfNativeCache.getPdfPath(tempDir, populated.cacheKey), 'utf8')).toBe('%PDF cached body');

    const res = new MockResponse();
    await pdfNativeCache.serveCachedPdf(mockRequest({}), res, tempDir, populated, 'private, max-age=7200');
    expect(res.statusCode).toBe(200);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-length']).toBe(16);
    expect(res.body()).toBe('%PDF cached body');

    const secondEntry = await pdfNativeCache.registerSourceUrl(tempDir, second, {maxAgeMs: 7200000, now: 2000});
    await pdfNativeCache.populateCache({}, tempDir, secondEntry, {
      timeout: {wholeCycle: '1s'},
      maxBytes: 1024
    });
    expect(secondEntry.cacheKey).toBe(firstEntry.cacheKey);
    expect(downloadSpy).toHaveBeenCalledTimes(1);
  });

  test('keeps serving a cached PDF after the source signature expires', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const cacheKey = 'e'.repeat(64);
    const metadata = {
      cacheKey,
      sourceExpiresAt: 1000,
      expiresAt: 10000,
      etag: `"${cacheKey}"`,
      lastModified: new Date(1000).toUTCString(),
      contentType: 'application/pdf'
    };
    await fs.writeFile(pdfNativeCache.getPdfPath(tempDir, cacheKey), '0123456789');

    expect(pdfNativeCache.getCacheMissState(metadata, true, 2000)).toEqual({canServe: true, shouldPopulate: false});

    const res = new MockResponse();
    await pdfNativeCache.serveCachedPdf(mockRequest({Range: 'bytes=0-2'}), res, tempDir, metadata, 'private, max-age=7200');

    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 0-2/10');
    expect(res.body()).toBe('012');
  });

  test('returns 410 for a cache miss after the source signature expires', () => {
    expect(pdfNativeCache.getCacheMissState({
      cacheKey: 'f'.repeat(64),
      sourceExpiresAt: 1000,
      expiresAt: 10000
    }, false, 2000)).toEqual({canServe: false, shouldPopulate: false, statusCode: 410});
  });

  test('serves 304 for unchanged cached PDFs', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const cacheKey = 'c'.repeat(64);
    const metadata = {
      cacheKey,
      etag: `"${cacheKey}"`,
      lastModified: new Date(1000).toUTCString(),
      contentType: 'application/pdf'
    };
    await fs.writeFile(pdfNativeCache.getPdfPath(tempDir, cacheKey), '0123456789');

    const res = new MockResponse();
    await pdfNativeCache.serveCachedPdf(mockRequest({'If-None-Match': `"${cacheKey}"`}), res, tempDir, metadata, 'private, max-age=7200');

    expect(res.statusCode).toBe(304);
    expect(res.headers.etag).toBe(`"${cacheKey}"`);
    expect(res.body()).toBe('');
  });

  test('serves 304 for cached PDFs that are not modified since the browser copy', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const cacheKey = 'c'.repeat(64);
    const metadata = {
      cacheKey,
      etag: `"${cacheKey}"`,
      lastModified: new Date(1000).toUTCString(),
      contentType: 'application/pdf'
    };
    await fs.writeFile(pdfNativeCache.getPdfPath(tempDir, cacheKey), '0123456789');

    const res = new MockResponse();
    await pdfNativeCache.serveCachedPdf(mockRequest({'If-Modified-Since': new Date(2000).toUTCString()}), res, tempDir, metadata, 'private, max-age=7200');

    expect(res.statusCode).toBe(304);
    expect(res.headers['cache-control']).toBe('private, max-age=7200');
    expect(res.body()).toBe('');
  });

  test('rejects invalid ranges for cached PDFs', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-pdf-native-cache-'));
    const cacheKey = 'd'.repeat(64);
    const metadata = {
      cacheKey,
      etag: `"${cacheKey}"`,
      lastModified: new Date(1000).toUTCString(),
      contentType: 'application/pdf'
    };
    await fs.writeFile(pdfNativeCache.getPdfPath(tempDir, cacheKey), '0123456789');

    const res = new MockResponse();
    await pdfNativeCache.serveCachedPdf(mockRequest({Range: 'bytes=10-20'}), res, tempDir, metadata, 'private, max-age=7200');

    expect(res.statusCode).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */10');
  });
});
