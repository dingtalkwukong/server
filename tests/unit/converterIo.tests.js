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
const co = require('co');

function loggerMock() {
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
}

function loadConverter(storageMock) {
  jestGlobals.resetModules();
  jestGlobals.doMock('../../Common/sources/logger', loggerMock);
  jestGlobals.doMock('../../Common/sources/runtime/profile', () => ({
    isMemoryRuntime: jestGlobals.fn().mockReturnValue(true),
    resetCache: jestGlobals.fn()
  }));
  jestGlobals.doMock('../../Common/sources/storage/storage-base', () => storageMock);
  return require('../../FileConverter/sources/converter');
}

describe('converter storage I/O', () => {
  let tempDir;

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, {recursive: true, force: true});
      tempDir = null;
    }
    jestGlobals.resetModules();
    jestGlobals.dontMock('../../Common/sources/logger');
    jestGlobals.dontMock('../../Common/sources/runtime/profile');
    jestGlobals.dontMock('../../Common/sources/storage/storage-base');
  });

  test('downloadFileFromStorage streams each object to disk', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oo-converter-io-'));
    const contents = {
      'root/a.txt': 'alpha',
      'root/nested/b.txt': 'beta'
    };
    const storageMock = {
      listObjects: jestGlobals.fn().mockResolvedValue(Object.keys(contents)),
      getRelativePath: (base, file) => file.substring(base.length + 1),
      createReadStream: jestGlobals.fn(async (_ctx, file) => ({
        contentLength: contents[file].length,
        readStream: Readable.from([contents[file]])
      })),
      getObject: jestGlobals.fn()
    };
    const converter = loadConverter(storageMock);
    const ctx = {logger: {debug: jestGlobals.fn(), info: jestGlobals.fn(), warn: jestGlobals.fn(), error: jestGlobals.fn()}};

    const count = await co(converter._downloadFileFromStorageForTesting(ctx, 'root', tempDir));

    expect(count).toBe(2);
    expect(storageMock.createReadStream).toHaveBeenCalledTimes(2);
    expect(storageMock.getObject).not.toHaveBeenCalled();
    await expect(fs.readFile(path.join(tempDir, 'a.txt'), 'utf8')).resolves.toBe('alpha');
    await expect(fs.readFile(path.join(tempDir, 'nested', 'b.txt'), 'utf8')).resolves.toBe('beta');
  });
});
