// Nest의 ESM 형식 판별기를 실제 Node 런타임에서 검증한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { S3Client } = require('@aws-sdk/client-s3');

const samples = {
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQARIP/9k=',
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mOQ7y0EAAHsAR7hFDNzAAAAAElFTkSuQmCC',
  webp: 'UklGRjQAAABXRUJQVlA4ICgAAABwAQCdASoBAAEAAUAmJaACdAGIQAD+7GrPB/9NI//ppH/9NI+U0AAA',
  gif: 'R0lGODdhAQABAIEAAB+NcQAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==',
};

test('admin upload detects supported image bytes before writing to storage', async (t) => {
  Object.assign(process.env, {
    R2_BUCKET: 'fixture',
    R2_PUBLIC_URL: 'https://assets.example.invalid/',
    R2_ENDPOINT: 'https://storage.example.invalid',
    R2_ACCESS_KEY_ID: 'fixture',
    R2_SECRET_ACCESS_KEY: 'fixture',
  });
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({}));
  const {
    AdminUploadsController,
  } = require('../src/features/admin/admin-uploads.controller.ts');
  const controller = new AdminUploadsController();
  const upload = (buffer, mimetype) =>
    controller.upload({
      buffer,
      mimetype,
      size: buffer.length,
      originalname: 'fixture-private-name.txt',
    });

  for (const [format, sample] of Object.entries(samples)) {
    const bytes = Buffer.from(sample, 'base64');
    const mime = 'image/' + format;
    const result = await upload(bytes, mime);
    const input = send.mock.calls.at(-1).arguments[0].input;
    const extension = format === 'jpeg' ? 'jpg' : format;
    assert.match(
      result.key,
      new RegExp('^uploads/[0-9a-f-]{36}\\.' + extension + '$'),
    );
    assert.equal(result.url, 'https://assets.example.invalid/' + result.key);
    assert.equal(input.Key, result.key);
    assert.equal(input.ContentType, mime);
    assert.deepEqual(input.Body, bytes);
  }

  const png = Buffer.from(samples.png, 'base64');
  for (const [bytes, mime] of [
    [Buffer.from('plain text fixture'), 'image/png'],
    [png, 'image/jpeg'],
    [Buffer.alloc(0), 'image/png'],
    [png, 'application/octet-stream'],
  ]) {
    await assert.rejects(upload(bytes, mime), { status: 400 });
  }
  assert.equal(send.mock.callCount(), 4);
});
