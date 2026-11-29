// node test/version.test.js
const assert = require('node:assert');
const { isNewer, parseVersion } = require('../app/version');

assert.deepStrictEqual(parseVersion('v0.5.0'), [0, 5, 0]);
assert.ok(isNewer({ version: '0.6.0' }, { version: '0.5.0', build: '20261127' }));
assert.ok(!isNewer({ version: '0.5.0', build: '20261127' }, { version: '0.5.0', build: '20261127' }));
assert.ok(isNewer({ version: '0.5.0', build: '20261128' }, { version: '0.5.0', build: '20261127' }));
assert.ok(!isNewer({ version: '0.4.9' }, { version: '0.5.0' }));
assert.ok(isNewer({ version: '1.0.0' }, { version: '0.12.3' }));
console.log('version tests passed');
