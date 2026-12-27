import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HttpError, isHttpError,
} from 'httpd-typescript/errors';
import { isHttpError as fromRoot } from 'httpd-typescript';

test('isHttpError matches the public class and statusCode', () => {
  assert.equal(fromRoot, isHttpError);
  const error = new HttpError(404, 'Not found');
  assert.ok(isHttpError(error));
  assert.ok(isHttpError(error, 404));
  assert.ok(isHttpError(error, -1, 404));
  assert.equal(isHttpError(error, -1), false);
  assert.equal(isHttpError({ statusCode: 404 }), false);
  assert.equal(isHttpError(null), false);
});
