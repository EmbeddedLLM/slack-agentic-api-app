import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { GithubIssues, githubIssuesConfig, githubIssueReply } from '../src/github-issues.js';

const args = { title: 'Login page stays blank', body: 'After signing in, the page stays blank. Expected: the dashboard.' };
const raw = JSON.stringify(args);
const issue = { number: 23, html_url: 'https://github.com/example/private-repo/issues/23' };
function temp(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'github-issues-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function fixture(t, override) {
  const config = { enabled: true, repo: 'example/private-repo', token: 'private-issue-test-token', dir: temp(t) };
  const job = { teamId: 'T1', user: 'U1', channel: 'C1', requestTs: '123.456' };
  const calls = [];
  const settings = { fetchImpl: async (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    return override ? override(url, options) : Response.json(issue, { status: 201 });
  } };
  const service = new GithubIssues(config, settings);
  const context = { job, authorize: async () => true };
  return { config, job, context, settings, service, calls, run: service.handler(context) };
}

test('private token loads separately and cannot reuse the public GitHub token', t => {
  const root = temp(t);
  writeFileSync(path.join(root, '.env.gateway'), 'GITHUB_MCP_TOKEN=public-test-token\nGITHUB_ISSUES_TOKEN=private-test-token\n');
  const env = { GITHUB_ISSUES_ENABLED: 'true', GITHUB_ISSUES_REPO: 'example/private-repo' };
  const config = githubIssuesConfig(env, root);
  assert.equal(config.token, 'private-test-token');
  assert.equal(config.repo, 'example/private-repo');
  assert.equal(githubIssuesConfig({}, root).token, '');
  assert.throws(() => githubIssuesConfig({ ...env, GITHUB_ISSUES_TOKEN: 'public-test-token' }, root), /separate tokens/);
  assert.throws(() => githubIssuesConfig({ ...env, GITHUB_ISSUES_TOKEN: '' }, root), /dedicated/);
  for (const repo of ['https://github.com/example/repo', 'example/../other', 'example/..', 'example/repo?extra', 'example/repo/issues', 'example/repo\r\n']) {
    // Surrounding whitespace is intentionally trimmed; embedded path/header syntax is rejected.
    if (repo.trim() === 'example/repo') continue;
    assert.throws(() => githubIssuesConfig({ ...env, GITHUB_ISSUES_REPO: repo }, root), /owner\/repo/);
  }
});

test('only title/body reach one fixed POST; concurrent calls and restarts reuse its receipt', async t => {
  const f = fixture(t);
  const results = await Promise.all([f.run(raw), f.run(raw), f.run(JSON.stringify({ title: 'Changed', body: 'Changed' }))]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://api.github.com/repos/example/private-repo/issues');
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(f.calls[0].redirect, 'error');
  assert.equal(f.calls[0].headers.Authorization, 'Bearer private-issue-test-token');
  assert.deepEqual(f.calls[0].body, args);
  assert.ok(results.every(result => result.ok && result.url === issue.html_url));
  assert.ok(!JSON.stringify(results).includes(f.config.token));
  assert.ok(!JSON.stringify(f.service.tool()).includes(f.config.token));
  assert.deepEqual(Object.keys(f.service.tool().parameters.properties), ['title', 'body', 'image_ids']);
  const restarted = new GithubIssues(f.config, f.settings);
  assert.equal((await restarted.handler(f.context)(raw)).reused, true);
  assert.equal(f.calls.length, 1);
  const record = path.join(f.config.dir, readdirSync(f.config.dir)[0]);
  assert.equal(statSync(record).mode & 0o777, 0o600);
  assert.ok(!readFileSync(record, 'utf8').includes(f.config.token));
  assert.match(githubIssueReply(results[0]), /issues\/23/);
});

test('rejects alternate repo/action/issue fields, missing content, and revoked permission before writes', async t => {
  const f = fixture(t);
  for (const extra of [{ repo: 'other/repo' }, { method: 'update' }, { issue_number: 1 }, { state: 'closed' }, { labels: ['bug'] }, { assignees: ['someone'] }]) {
    assert.equal((await f.run(JSON.stringify({ ...args, ...extra }))).ok, false);
  }
  for (const invalid of [{ ...args, title: '' }, { ...args, title: 'x\ny' }, { ...args, body: '' }, { ...args, body: 'x'.repeat(60001) }]) assert.equal((await f.run(JSON.stringify(invalid))).ok, false);
  let checks = 0;
  assert.equal((await f.service.handler({ ...f.context, authorize: async () => ++checks === 1 })(raw)).ok, false);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.run(raw, { signal: controller.signal }));
  assert.equal(f.calls.length, 0);
});

test('uncertain network result or 5xx never automatically retries the issue POST', async t => {
  for (const upstream of [() => { throw new Error('private-issue-test-token'); }, () => new Response('secret', { status: 503 })]) {
    const f = fixture(t, upstream);
    const first = await f.run(raw);
    assert.equal(first.outcome_unknown, true);
    assert.ok(!JSON.stringify(first).includes(f.config.token));
    await f.run(raw);
    await new GithubIssues(f.config, f.settings).handler(f.context)(raw);
    assert.equal(f.calls.length, 1);
  }
});

test('201 with a bad link/body preserves creation and never invents or duplicates the issue', async t => {
  for (const response of [() => new Response('invalid JSON', { status: 201 }),
    ...['https://evil.example/issues/23', 'https://github.com/other/repo/issues/23', 'https://user:secret@github.com/example/private-repo/issues/23'].map(html_url => () => Response.json({ ...issue, html_url }, { status: 201 }))]) {
    const f = fixture(t, response);
    const result = await f.run(raw);
    assert.equal(result.created, true);
    assert.equal(result.ok, false);
    assert.equal(result.url, undefined);
    assert.match(githubIssueReply(result), /GitHub created the issue/);
    await new GithubIssues(f.config, f.settings).handler(f.context)(raw);
    assert.equal(f.calls.length, 1);
  }
});

test('HTTP rejection stays sanitized and later invalid arguments do not erase the confirmed receipt', async t => {
  const denied = fixture(t, () => Response.json({ error: 'private-issue-test-token' }, { status: 403 }));
  const failure = await denied.run(raw);
  assert.equal(failure.created, false);
  assert.ok(!JSON.stringify(failure).includes(denied.config.token));
  const f = fixture(t);
  await f.run(raw);
  await f.run(JSON.stringify({ ...args, repo: 'other/repo' }));
  assert.equal(f.job.githubIssueReceipt.url, issue.html_url);
});

async function imageFixture(t, { metadata = {}, upload, create, authorize } = {}) {
  const config = { enabled: true, repo: 'example/private-repo', token: 'private-issue-test-token', dir: temp(t) };
  const job = { teamId: 'T1', user: 'U1', channel: 'C1', requestTs: '456.789' };
  const calls = [];
  const buffer = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const images = { image_1: { buffer }, image_2: { buffer } };
  const settings = { fetchImpl: async (url, options) => {
    calls.push({ url, ...options });
    if (url === 'https://api.github.com/repos/example/private-repo') return Response.json({ id: 123, full_name: config.repo, private: true, has_issues: true, permissions: { push: true }, ...metadata });
    if (url.startsWith('https://uploads.github.com/user-attachments/assets?')) return upload ? upload(url, options) : Response.json({ url: 'https://github.com/user-attachments/assets/image-test-id' });
    if (url === 'https://api.github.com/repos/example/private-repo/issues') return create ? create(url, options) : Response.json(issue, { status: 201 });
    throw new Error('Unexpected endpoint');
  } };
  const service = new GithubIssues(config, settings);
  const context = { job, images, authorize: authorize || (async () => true) };
  return { config, job, images, calls, service, settings, context, run: service.handler(context), raw: JSON.stringify({ ...args, image_ids: ['image_1'] }) };
}

test('uploads Slack image bytes to native GitHub assets and embeds them in one new issue, once across retries', async t => {
  const f = await imageFixture(t);
  const [result, duplicate] = await Promise.all([f.run(f.raw), f.run(f.raw)]);
  assert.equal(result.ok, true);
  assert.equal(result.attachments_count, 1);
  assert.equal(duplicate.reused, true);
  assert.equal(f.calls.length, 3);
  const assetCall = f.calls[1], url = new URL(assetCall.url);
  assert.equal(url.origin, 'https://uploads.github.com');
  assert.deepEqual(Object.fromEntries(url.searchParams), { name: 'image_1.png', content_type: 'image/png', repository_id: '123' });
  assert.equal(assetCall.method, 'POST');
  assert.equal(assetCall.headers['Content-Type'], 'application/octet-stream');
  assert.deepEqual(assetCall.body, f.images.image_1.buffer);
  assert.ok(f.calls.every(call => call.redirect === 'error' && call.headers.Authorization === `Bearer ${f.config.token}`));
  assert.deepEqual(JSON.parse(f.calls[2].body), { ...args, body: `${args.body}\n\n![Attached image 1](https://github.com/user-attachments/assets/image-test-id)` });
  assert.match(githubIssueReply(result), /with 1 image attachment/);
  await new GithubIssues(f.config, f.settings).handler({ ...f.context, images: {} })(f.raw);
  assert.equal(f.calls.length, 3, 'a restarted request reuses receipts even after temporary image files are gone');
  const state = readFileSync(path.join(f.config.dir, readdirSync(f.config.dir)[0]), 'utf8');
  assert.ok(state.includes('user-attachments/assets/image-test-id') && !state.includes(f.config.token));
});

test('rejects unrelated, invalid, oversized or missing images and non-private destinations before mutations', async t => {
  for (const image_ids of [['image_3'], ['../secret.png'], ['https://files.slack.com/pic.png'], ['image_1', 'image_1'], ['image_1', 'image_2', 'image_3', 'image_4', 'image_5', 'image_6']]) {
    const f = await imageFixture(t);
    assert.equal((await f.run(JSON.stringify({ ...args, image_ids }))).ok, false);
    assert.equal(f.calls.length, 0);
  }
  for (const buffer of [Buffer.from('not an image'), Buffer.alloc(10 * 1024 * 1024 + 1)]) {
    const f = await imageFixture(t);
    f.images.image_1.buffer = buffer;
    assert.equal((await f.run(f.raw)).created, false);
    assert.equal(f.calls.length, 0);
  }
  for (const metadata of [{ private: false }, { full_name: 'other/repo' }, { id: -1 }, { has_issues: false }, { archived: true }, { permissions: { push: false } }]) {
    const f = await imageFixture(t, { metadata });
    assert.equal((await f.run(f.raw)).created, false);
    assert.equal(f.calls.length, 1);
  }
});

test('refused, partial and uncertain uploads never create an incomplete issue or repeat asset uploads', async t => {
  for (const fail of [() => Response.json({ secret: 'private-issue-test-token' }, { status: 403 }),
    () => { throw new Error('private-issue-test-token'); },
    () => Response.json({ url: 'https://evil.example/image.png' }),
    () => Response.json({ url: 'https://private-issue-test-token@github.com/user-attachments/assets/x' })]) {
    let uploads = 0;
    const f = await imageFixture(t, { upload: () => ++uploads === 1 ? Response.json({ url: 'https://github.com/user-attachments/assets/first-image' }) : fail() });
    const raw = JSON.stringify({ ...args, image_ids: ['image_1', 'image_2'] });
    const result = await f.run(raw);
    assert.equal(result.created, false);
    assert.equal(result.attachments_uploaded, 1);
    assert.ok(!JSON.stringify(result).includes(f.config.token));
    assert.match(result.error, /No issue was created/);
    assert.equal(f.calls.length, 3);
    await f.run(raw);
    await new GithubIssues(f.config, f.settings).handler(f.context)(raw);
    assert.equal(f.calls.length, 3);
  }
});

test('cancel or access revocation after an upload stops issue creation and keeps uploaded receipts', async t => {
  for (const mode of ['cancel', 'revoke']) {
    const controller = new AbortController();
    let allowed = true;
    const f = await imageFixture(t, { authorize: async () => allowed, upload: () => {
      if (mode === 'cancel') controller.abort(); else allowed = false;
      return Response.json({ url: 'https://github.com/user-attachments/assets/first-image' });
    } });
    const result = await f.run(f.raw, { signal: controller.signal });
    assert.equal(result.created, false);
    assert.equal(result.attachments_uploaded, 1);
    assert.equal(f.calls.length, 2);
    assert.match(result.error, /No issue was created/);
  }
});

test('interrupted uploads and an uncertain issue POST are not repeated on restart', async t => {
  const f = await imageFixture(t, { create: () => { throw new Error('lost response'); } });
  assert.equal((await f.run(f.raw)).outcome_unknown, true);
  const record = path.join(f.config.dir, readdirSync(f.config.dir)[0]);
  for (const status of ['uploading', 'pending']) {
    writeFileSync(record, JSON.stringify({ status, uploaded_images: [{ id: 'image_1', url: 'https://github.com/user-attachments/assets/first-image' }] }));
    const result = await new GithubIssues(f.config, f.settings).handler(f.context)(f.raw);
    assert.equal(result.reused, true);
    if (status === 'uploading') assert.equal(result.created, false);
    else assert.equal(result.outcome_unknown, true);
    assert.equal(f.calls.length, 3);
  }
});
