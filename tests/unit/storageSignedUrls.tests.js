/*
 * Copyright (C) Ascensio System SIA, 2009-2026
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

'use strict';

const {describe, afterEach, test, expect, jest: jestGlobals} = require('@jest/globals');

function loadStorageBase() {
  jestGlobals.resetModules();
  jestGlobals.doMock('../../Common/sources/storage/storage-fs', () => ({}));
  jestGlobals.doMock('../../Common/sources/storage/storage-s3', () => ({}));
  jestGlobals.doMock('../../Common/sources/storage/storage-az', () => ({}));
  return require('../../Common/sources/storage/storage-base');
}

describe('storage signed URL concurrency helper', () => {
  afterEach(() => {
    jestGlobals.resetModules();
    jestGlobals.dontMock('../../Common/sources/storage/storage-fs');
    jestGlobals.dontMock('../../Common/sources/storage/storage-s3');
    jestGlobals.dontMock('../../Common/sources/storage/storage-az');
  });

  test('preserves result order while limiting concurrency to 64', async () => {
    const storage = loadStorageBase();
    const input = Array.from({length: 96}, (_unused, index) => index);
    let inFlight = 0;
    let maxInFlight = 0;

    const output = await storage._mapLimitForTesting(input, 64, async value => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 1));
      inFlight -= 1;
      return value * 2;
    });

    expect(output).toEqual(input.map(value => value * 2));
    expect(maxInFlight).toBeLessThanOrEqual(64);
    expect(maxInFlight).toBeGreaterThan(1);
  });
});
