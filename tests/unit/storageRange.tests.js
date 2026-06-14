/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, afterEach, test, expect, jest: jestGlobals} = require('@jest/globals');
const {Readable} = require('stream');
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

async function streamToString(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString();
}

function mockDependency(name, factory) {
  jestGlobals.doMock(name, factory, {virtual: true});
  try {
    jestGlobals.doMock(require.resolve(`../../Common/node_modules/${name}`), factory);
  } catch (_err) {
    // Some packages are not installed in every test profile; the virtual mock above is enough.
  }
}

function loadParseSingleRange() {
  jestGlobals.resetModules();
  jestGlobals.doMock('../../Common/sources/storage/storage-base', () => ({
    needServeStatic: () => false
  }));
  return require('../../DocService/sources/routes/static')._private.parseSingleRange;
}

describe('static cache Range parser', () => {
  test('parses closed, open-ended, and suffix byte ranges', () => {
    const parseSingleRange = loadParseSingleRange();

    expect(parseSingleRange('bytes=0-99', 1000)).toEqual({start: 0, end: 99, contentLength: 100});
    expect(parseSingleRange('bytes=500-', 1000)).toEqual({start: 500, end: 999, contentLength: 500});
    expect(parseSingleRange('bytes=-200', 1000)).toEqual({start: 800, end: 999, contentLength: 200});
  });

  test('marks malformed and unsatisfiable ranges invalid', () => {
    const parseSingleRange = loadParseSingleRange();

    expect(parseSingleRange('bytes=100-50', 1000)).toEqual({invalid: true});
    expect(parseSingleRange('bytes=1000-', 1000)).toEqual({invalid: true});
    expect(parseSingleRange('bytes=0-1,3-4', 1000)).toEqual({invalid: true});
    expect(parseSingleRange('items=0-1', 1000)).toEqual({invalid: true});
  });
});

describe('storage range streams', () => {
  let tempDir;

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, {recursive: true, force: true});
      tempDir = null;
    }
    jestGlobals.resetModules();
  });

  test('filesystem backend streams only requested bytes', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-storage-range-'));
    await fs.writeFile(path.join(tempDir, 'sample.bin'), '0123456789');

    const storageFs = require('../../Common/sources/storage/storage-fs');
    const result = await storageFs.createReadStream({fs: {folderPath: tempDir}}, 'sample.bin', {start: 2, end: 5});

    expect(result.contentLength).toBe(4);
    expect(await streamToString(result.readStream)).toBe('2345');
  });

  test('S3 backend passes byte ranges to GetObject', async () => {
    let lastInput;
    class FakeCommand {
      constructor(input) {
        this.input = input;
      }
    }
    class FakeS3Client {
      send(command) {
        lastInput = command.input;
        return Promise.resolve({ContentLength: 4, Body: Readable.from(['data'])});
      }
    }

    jestGlobals.resetModules();
    mockDependency('@aws-sdk/client-s3', () => ({
      S3Client: FakeS3Client,
      ListObjectsCommand: FakeCommand,
      HeadObjectCommand: FakeCommand,
      GetObjectCommand: FakeCommand,
      PutObjectCommand: FakeCommand,
      CopyObjectCommand: FakeCommand,
      DeleteObjectsCommand: FakeCommand,
      DeleteObjectCommand: FakeCommand
    }));
    mockDependency('@aws-sdk/s3-request-presigner', () => ({getSignedUrl: jestGlobals.fn()}));
    mockDependency('@smithy/node-http-handler', () => ({NodeHttpHandler: class {}}));

    const storageS3 = require('../../Common/sources/storage/storage-s3');
    await storageS3.createReadStream({
      bucketName: 'bucket',
      storageFolderName: 'cache',
      region: 'us-east-1',
      endpoint: '',
      sslEnabled: true,
      s3ForcePathStyle: false
    }, 'doc.pdf', {start: 10, end: 19});

    expect(lastInput).toMatchObject({
      Bucket: 'bucket',
      Key: 'cache/doc.pdf',
      Range: 'bytes=10-19'
    });
  });

  test('Azure backend passes offset and count to download', async () => {
    let downloadArgs;
    const blobClient = {
      download: jestGlobals.fn((offset, count, options) => {
        downloadArgs = {offset, count, options};
        return Promise.resolve({contentLength: 5, readableStreamBody: Readable.from(['hello'])});
      })
    };

    jestGlobals.resetModules();
    mockDependency('@azure/storage-blob', () => ({
      StorageSharedKeyCredential: class {},
      BlobServiceClient: class {
        getContainerClient() {
          return {
            getBlockBlobClient() {
              return blobClient;
            }
          };
        }
      },
      generateBlobSASQueryParameters: jestGlobals.fn(),
      BlobSASPermissions: {parse: jestGlobals.fn()}
    }));

    const storageAz = require('../../Common/sources/storage/storage-az');
    await storageAz.createReadStream({
      endpoint: 'https://example.blob.core.windows.net',
      accessKeyId: 'account',
      secretAccessKey: 'secret',
      bucketName: 'container',
      storageFolderName: 'cache',
      commandOptions: {az: {}}
    }, 'doc.pdf', {start: 5, end: 9});

    expect(downloadArgs).toEqual({offset: 5, count: 5, options: undefined});
  });
});
