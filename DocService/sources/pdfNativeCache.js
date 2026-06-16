/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * This program is a free software product. You can redistribute it and/or
 * modify it under the terms of the GNU Affero General Public License (AGPL)
 * version 3 as published by the Free Software Foundation, together with the
 * additional terms provided in the LICENSE file.
 *
 * This program is distributed WITHOUT ANY WARRANTY; without even the implied
 * warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. For
 * details, see the GNU AGPL at: https://www.gnu.org/licenses/agpl-3.0.html
 *
 * You can contact Ascensio System SIA by email at info@onlyoffice.com
 * or by postal mail at 20A-6 Ernesta Birznieka-Upisha Street, Riga,
 * LV-1050, Latvia, European Union.
 *
 * The interactive user interfaces in modified versions of the Program
 * are required to display Appropriate Legal Notices in accordance with
 * Section 5 of the GNU AGPL version 3.
 *
 * No trademark rights are granted under this License.
 *
 * All non-code elements of the Product, including illustrations,
 * icon sets, and technical writing content, are licensed under the
 * Creative Commons Attribution-ShareAlike 4.0 International License:
 * https://creativecommons.org/licenses/by-sa/4.0/legalcode
 *
 * This license applies only to such non-code elements of the Program, which
 * remains licensed under the GNU Affero General Public License v3.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsPromises = require('fs/promises');
const path = require('path');
const {pipeline} = require('node:stream/promises');
const ms = require('ms');
const config = require('config');

const constants = require('./../../Common/sources/constants');
const utils = require('./../../Common/sources/utils');

const DEFAULT_CACHE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const CONFIG_KEY_NATIVE_PDF_CACHE = 'services.CoAuthoring.server.nativePdfCache';
const DEFAULT_NATIVE_PDF_CACHE = {
  enabled: false,
  folderPath: 'production-linux' === process.env.NODE_ENV ?
    '/var/lib/onlyoffice/documentserver/App_Data/pdf-native-cache' :
    '../App_Data/pdf-native-cache',
  maxAge: '2h',
  cacheControl: 'private, max-age=7200'
};
const SIGNATURE_QUERY_KEYS = new Set([
  'expires',
  'signature',
  'ossaccesskeyid',
  'awsaccesskeyid',
  'security-token',
  'x-oss-security-token'
]);
const CACHE_KEY_REGEX = /^[a-f0-9]{64}$/;
const cfgNativePdfCache = Object.assign(
  {},
  DEFAULT_NATIVE_PDF_CACHE,
  config.has(CONFIG_KEY_NATIVE_PDF_CACHE) ? config.get(CONFIG_KEY_NATIVE_PDF_CACHE) : {}
);
const populateLocks = new Map();

function parseDurationMs(value, defaultValue) {
  if ('number' === typeof value && Number.isFinite(value)) {
    return value;
  }
  const parsed = ms(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function getSettings(ctx) {
  const cfg = Object.assign({}, DEFAULT_NATIVE_PDF_CACHE, ctx.getCfg(CONFIG_KEY_NATIVE_PDF_CACHE, cfgNativePdfCache) || {});
  const maxAgeMs = parseDurationMs(cfg.maxAge, DEFAULT_CACHE_MAX_AGE_MS);
  const cacheDir = path.resolve(cfg.folderPath);
  const cacheControl = cfg.cacheControl || `private, max-age=${Math.max(1, Math.floor(maxAgeMs / 1000))}`;

  return {
    enabled: cfg.enabled !== false,
    cacheDir,
    maxAgeMs,
    cacheControl
  };
}

function isSignatureQueryParam(name) {
  const lower = String(name).toLowerCase();
  return SIGNATURE_QUERY_KEYS.has(lower) ||
    lower.startsWith('x-amz-') ||
    lower.startsWith('x-oss-') ||
    lower.startsWith('response-');
}

function toAbsoluteUrl(value, baseUrl) {
  return new URL(value, baseUrl || 'http://documentserver.local').toString();
}

function extractSourceUrl(documentUrl, baseUrl) {
  if (!documentUrl) {
    return '';
  }

  const parsedDocumentUrl = new URL(documentUrl, baseUrl || 'http://documentserver.local');
  const nestedUrl = parsedDocumentUrl.searchParams.get('url');
  return nestedUrl ? toAbsoluteUrl(nestedUrl, baseUrl) : parsedDocumentUrl.toString();
}

function isDownloadFileProxyUrl(parsedDocumentUrl) {
  return /(?:^|\/)downloadfile(?:\/|$)/.test(parsedDocumentUrl.pathname);
}

function resolveRegisterSource(params, baseUrl) {
  const document = params.document || {};
  const fileType = String(params.fileType || document.fileType || '').toLowerCase();
  const documentUrl = params.documentUrl || params.url || document.url;
  let parsedDocumentUrl;
  let sourceUrl;
  let sourceUrlParsed;

  if ('pdf' !== fileType) {
    return {error: true, statusCode: 415};
  }
  if (!documentUrl) {
    return {error: true, statusCode: 400, message: 'documentUrl is required'};
  }

  try {
    parsedDocumentUrl = new URL(documentUrl, baseUrl || 'http://documentserver.local');
    if (isDownloadFileProxyUrl(parsedDocumentUrl) && !parsedDocumentUrl.searchParams.get('url')) {
      return {error: true, statusCode: 400, message: 'source url is required'};
    }
    sourceUrl = extractSourceUrl(documentUrl, baseUrl);
    sourceUrlParsed = new URL(sourceUrl);
  } catch (err) {
    return {error: true, statusCode: 400, message: 'documentUrl is invalid'};
  }

  if (!sourceUrlParsed.hostname || !/^https?:$/.test(sourceUrlParsed.protocol)) {
    return {error: true, statusCode: 400, message: 'source url must be absolute'};
  }

  return {
    sourceUrl,
    sourceHostname: sourceUrlParsed.hostname
  };
}

function normalizeSourceUrl(sourceUrl) {
  const parsed = new URL(sourceUrl);
  const keptParams = [];

  parsed.searchParams.forEach((value, name) => {
    if (!isSignatureQueryParam(name)) {
      keptParams.push([name, value]);
    }
  });
  keptParams.sort((left, right) => {
    if (left[0] === right[0]) {
      return left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0;
    }
    return left[0] < right[0] ? -1 : 1;
  });

  parsed.search = '';
  parsed.hash = '';
  keptParams.forEach(([name, value]) => parsed.searchParams.append(name, value));
  return parsed.toString();
}

function getCacheKey(sourceUrl) {
  const normalizedSourceUrl = normalizeSourceUrl(sourceUrl);
  return crypto.createHash('sha256').update(`${normalizedSourceUrl}\npdf`).digest('hex');
}

function parseAmzDate(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value || '');
  if (!match) {
    return null;
  }
  return Date.UTC(
    parseInt(match[1], 10),
    parseInt(match[2], 10) - 1,
    parseInt(match[3], 10),
    parseInt(match[4], 10),
    parseInt(match[5], 10),
    parseInt(match[6], 10)
  );
}

function parseSourceExpiresAt(sourceUrl) {
  const parsed = new URL(sourceUrl);
  const expires = parsed.searchParams.get('Expires') || parsed.searchParams.get('expires');
  const amzDate = parsed.searchParams.get('X-Amz-Date');
  const amzExpires = parsed.searchParams.get('X-Amz-Expires');

  if (expires && /^\d+$/.test(expires)) {
    const numeric = parseInt(expires, 10);
    return numeric > 1000000000000 ? numeric : numeric * 1000;
  }

  if (amzDate && amzExpires && /^\d+$/.test(amzExpires)) {
    const startedAt = parseAmzDate(amzDate);
    return null === startedAt ? null : startedAt + parseInt(amzExpires, 10) * 1000;
  }

  return null;
}

function getPdfPath(cacheDir, cacheKey) {
  if (!CACHE_KEY_REGEX.test(cacheKey)) {
    return null;
  }
  return path.join(cacheDir, `${cacheKey}.pdf`);
}

function getMetadataPath(cacheDir, cacheKey) {
  if (!CACHE_KEY_REGEX.test(cacheKey)) {
    return null;
  }
  return path.join(cacheDir, `${cacheKey}.json`);
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
  } catch (err) {
    if ('ENOENT' === err.code) {
      return null;
    }
    throw err;
  }
}

async function writeJsonFile(filePath, data) {
  await fsPromises.mkdir(path.dirname(filePath), {recursive: true});
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsPromises.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fsPromises.rename(tmpPath, filePath);
}

async function statFile(filePath) {
  try {
    return await fsPromises.stat(filePath);
  } catch (err) {
    if ('ENOENT' === err.code) {
      return null;
    }
    throw err;
  }
}

async function registerSourceUrl(cacheDir, sourceUrl, options) {
  const now = options.now || Date.now();
  const maxAgeMs = options.maxAgeMs || DEFAULT_CACHE_MAX_AGE_MS;
  const normalizedSourceUrl = normalizeSourceUrl(sourceUrl);
  const cacheKey = getCacheKey(sourceUrl);
  const metadataPath = getMetadataPath(cacheDir, cacheKey);
  let metadata = await readJsonFile(metadataPath);

  const shouldRenewExpiresAt = !metadata || isExpiredAt(metadata.expiresAt, now);

  metadata = metadata || {
    cacheKey,
    normalizedSourceUrl,
    fileType: 'pdf',
    createdAt: new Date(now).toISOString(),
    etag: `"${cacheKey}"`,
    lastModified: new Date(now).toUTCString(),
    contentType: 'application/pdf'
  };

  metadata.sourceUrl = sourceUrl;
  metadata.normalizedSourceUrl = normalizedSourceUrl;
  metadata.sourceExpiresAt = parseSourceExpiresAt(sourceUrl);
  metadata.updatedAt = new Date(now).toISOString();
  if (shouldRenewExpiresAt) {
    metadata.expiresAt = now + maxAgeMs;
  }

  await writeJsonFile(metadataPath, metadata);
  return metadata;
}

async function readMetadata(cacheDir, cacheKey) {
  const metadataPath = getMetadataPath(cacheDir, cacheKey);
  if (!metadataPath) {
    return null;
  }
  return readJsonFile(metadataPath);
}

async function hasCachedPdf(cacheDir, cacheKey) {
  const pdfPath = getPdfPath(cacheDir, cacheKey);
  if (!pdfPath) {
    return false;
  }
  return !!(await statFile(pdfPath));
}

function isExpiredAt(expiresAt, now) {
  return Number.isFinite(expiresAt) && expiresAt <= now;
}

function getCacheMissState(metadata, hasCachedPdf, now) {
  if (hasCachedPdf) {
    return {canServe: true, shouldPopulate: false};
  }
  if (isExpiredAt(metadata.sourceExpiresAt, now)) {
    return {canServe: false, shouldPopulate: false, statusCode: 410};
  }
  return {canServe: true, shouldPopulate: true};
}

function createCacheToken(cacheKey, expiresAt, secret) {
  const payload = `${cacheKey}.${expiresAt}`;
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return `${payload}.${signature}`;
}

function verifyCacheToken(cacheKey, token, secret, now) {
  const match = /^([a-f0-9]{64})\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(token || '');
  if (!match || match[1] !== cacheKey) {
    return {ok: false, expired: false};
  }

  const expiresAt = parseInt(match[2], 10);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return {ok: false, expired: true};
  }

  const expected = createCacheToken(cacheKey, expiresAt, secret).split('.').pop();
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(match[3]);
  return {
    ok: expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer),
    expired: false,
    expiresAt
  };
}

function parseSingleRange(rangeHeader, totalLength) {
  if (!rangeHeader) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || match[1] === '' && match[2] === '') {
    return {invalid: true};
  }

  let start;
  let end;
  if (match[1] === '') {
    const suffixLength = parseInt(match[2], 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return {invalid: true};
    }
    start = Math.max(totalLength - suffixLength, 0);
    end = totalLength - 1;
  } else {
    start = parseInt(match[1], 10);
    end = match[2] === '' ? totalLength - 1 : parseInt(match[2], 10);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalLength) {
    return {invalid: true};
  }

  end = Math.min(end, totalLength - 1);
  return {start, end, contentLength: end - start + 1};
}

function isNotModified(req, metadata) {
  const etag = req.get('If-None-Match');
  const modifiedSince = req.get('If-Modified-Since');

  if (etag && etag.split(',').map(item => item.trim()).includes(metadata.etag)) {
    return true;
  }

  if (modifiedSince && metadata.lastModified) {
    const since = Date.parse(modifiedSince);
    const lastModified = Date.parse(metadata.lastModified);
    return Number.isFinite(since) && Number.isFinite(lastModified) && since >= lastModified;
  }

  return false;
}

function setCommonHeaders(res, metadata, cacheControl) {
  res.setHeader('Content-Type', metadata.contentType || 'application/pdf');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', metadata.etag);
  res.setHeader('Last-Modified', metadata.lastModified);
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('Content-Disposition', utils.getContentDisposition('document.pdf', null, constants.CONTENT_DISPOSITION_INLINE));
}

async function serveCachedPdf(req, res, cacheDir, metadata, cacheControl) {
  const pdfPath = getPdfPath(cacheDir, metadata.cacheKey);
  const stats = await statFile(pdfPath);
  if (!stats) {
    res.sendStatus(404);
    return;
  }

  if (!req.get('Range') && isNotModified(req, metadata)) {
    res.status(304);
    setCommonHeaders(res, metadata, cacheControl);
    res.end();
    return;
  }

  const range = parseSingleRange(req.get('Range'), stats.size);
  if (range && range.invalid) {
    res.status(416);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Range', `bytes */${stats.size}`);
    res.end();
    return;
  }

  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stats.size}`);
  }

  setCommonHeaders(res, metadata, cacheControl);
  res.setHeader('Content-Length', range ? range.contentLength : stats.size);
  await pipeline(fs.createReadStream(pdfPath, range ? {start: range.start, end: range.end} : undefined), res);
}

async function populateCache(ctx, cacheDir, metadata, downloadOptions) {
  const pdfPath = getPdfPath(cacheDir, metadata.cacheKey);
  const metadataPath = getMetadataPath(cacheDir, metadata.cacheKey);

  if (await statFile(pdfPath)) {
    return metadata;
  }

  if (populateLocks.has(metadata.cacheKey)) {
    return populateLocks.get(metadata.cacheKey);
  }

  const populatePromise = (async () => {
    await fsPromises.mkdir(cacheDir, {recursive: true});
    if (await statFile(pdfPath)) {
      return metadata;
    }

    const downloadResult = await utils.downloadUrlPromise(
      ctx,
      metadata.sourceUrl,
      downloadOptions.timeout,
      downloadOptions.maxBytes,
      downloadOptions.authorization,
      downloadOptions.isInJwtToken,
      undefined,
      true
    );
    const tmpPath = `${pdfPath}.${process.pid}.${Date.now()}.tmp`;

    try {
      await pipeline(downloadResult.stream, fs.createWriteStream(tmpPath));
      await fsPromises.rename(tmpPath, pdfPath);
    } catch (err) {
      await fsPromises.rm(tmpPath, {force: true});
      throw err;
    }

    const stats = await fsPromises.stat(pdfPath);
    metadata.size = stats.size;
    metadata.contentType = downloadResult.response.headers['content-type'] || 'application/pdf';
    metadata.lastModified = downloadResult.response.headers['last-modified'] || new Date(stats.mtimeMs).toUTCString();
    metadata.updatedAt = new Date().toISOString();
    await writeJsonFile(metadataPath, metadata);
    return metadata;
  })();

  populateLocks.set(metadata.cacheKey, populatePromise);
  try {
    return await populatePromise;
  } finally {
    populateLocks.delete(metadata.cacheKey);
  }
}

module.exports = {
  getSettings,
  extractSourceUrl,
  resolveRegisterSource,
  normalizeSourceUrl,
  getCacheKey,
  parseSourceExpiresAt,
  getPdfPath,
  registerSourceUrl,
  readMetadata,
  hasCachedPdf,
  isExpiredAt,
  getCacheMissState,
  createCacheToken,
  verifyCacheToken,
  populateCache,
  serveCachedPdf,
  _private: {
    parseSingleRange,
    isSignatureQueryParam,
    isNotModified
  }
};
