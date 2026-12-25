import assert from 'node:assert/strict';
import { hasForbiddenHostnameCharacters, validateTimeoutMs } from '../src/validation.ts';

assert.equal(hasForbiddenHostnameCharacters('docs.example.org'), false);
for (const host of ['bad host', 'host/path', 'host\r\n']) {
  assert.equal(hasForbiddenHostnameCharacters(host), true);
}
validateTimeoutMs('timeout', 1000);
assert.throws(() => validateTimeoutMs('timeout', -1), RangeError);
