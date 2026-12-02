import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { GithubImageUploader, prepareGithubImages, validateImageIds } from '../src/github-images.js';

test('preserves PNG/JPEG/GIF bytes and converts still WebP to supported PNG', async () => {
  for (const format of ['png', 'jpeg', 'gif', 'webp']) {
    const buffer = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#00ffff' } }).toFormat(format).toBuffer();
    const [image] = await prepareGithubImages(['image_1'], { image_1: { buffer } });
    assert.equal(image.contentType, `image/${format === 'webp' ? 'png' : format}`);
    if (format === 'webp') assert.equal((await sharp(image.buffer).metadata()).format, 'png');
    else assert.deepEqual(image.buffer, buffer);
  }
});

test('disallows animated WebP and does not accept inherited attachment IDs', async () => {
  const buffer = await sharp(Buffer.concat([Buffer.alloc(27, 0), Buffer.alloc(27, 255)]), { raw: { width: 3, height: 6, pageHeight: 3, channels: 3 } }).webp({ loop: 0, delay: [100, 100] }).toBuffer();
  assert.equal((await sharp(buffer).metadata()).pages, 2);
  await assert.rejects(prepareGithubImages(['image_1'], { image_1: { buffer } }), /supported image/);
  await assert.rejects(prepareGithubImages(['image_1'], Object.create({ image_1: { buffer } })), /not an attachment/);
  for (const ids of [null, 'image_1', ['image_0'], ['image_1\n'], [12]]) assert.throws(() => validateImageIds(ids));
});

test('repository failures never leak credential-bearing network errors or response bodies', async () => {
  for (const fetchImpl of [async () => { throw new Error('secret-value'); }, async () => Response.json({ secret: 'secret-value' }, { status: 403 }), async () => new Response('secret-value')]) {
    const uploader = new GithubImageUploader({ repo: 'example/private-repo', token: 'secret-value' }, { fetchImpl });
    await assert.rejects(uploader.repositoryId(), error => !error.message.includes('secret-value'));
  }
});
