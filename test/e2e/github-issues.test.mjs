import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { startBot, ok, J, finish } from './harness.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'github-issues-e2e-'));
const writes = [];
const downloads = [], uploads = [];
const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#ff0000' } }).png().toBuffer();
let rejected = false;
globalThis.fetch = async (url, options) => {
  if (url === 'https://files.slack.com/screenshot.png') {
    downloads.push(options);
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  }
  if (url === 'https://api.github.com/repos/example/private-repo') return Response.json({ id: 123, full_name: 'example/private-repo', private: true, has_issues: true, permissions: { push: true } });
  if (url.startsWith('https://uploads.github.com/user-attachments/assets?')) {
    uploads.push({ url, ...options });
    return Response.json({ url: 'https://github.com/user-attachments/assets/test-image' });
  }
  if (url !== 'https://api.github.com/repos/example/private-repo/issues' || options.method !== 'POST') throw new Error('Unexpected GitHub endpoint');
  writes.push({ url, headers: options.headers, body: JSON.parse(options.body) });
  return rejected ? Response.json({ error: 'private-issue-test-token' }, { status: 403 }) : Response.json({ number: writes.length, html_url: `https://github.com/example/private-repo/issues/${writes.length}` }, { status: 201 });
};
const bot = await startBot({ GITHUB_ISSUES_ENABLED: 'true', GITHUB_ISSUES_REPO: 'example/private-repo',
  GITHUB_ISSUES_TOKEN: 'private-issue-test-token', GITHUB_ISSUES_STATE_DIR: dir, GITHUB_MCP_LABEL: 'github_public' });
bot.setMode('github-issue');
await bot.mention('UMEM', 'open a GitHub issue: login stays blank');
const request = bot.gateway.requests[0];
const create = request.tools.find(t => t.name === 'create_github_issue');
const read = request.tools.find(t => t.server_label === 'github_public');
ok(create?.strict && J(create.parameters.required) === J(['title', 'body', 'image_ids']), 'members get a create-only function accepting title, body and current attachment IDs');
ok(read?.allowed_tools.includes('issue_read') && !read.allowed_tools.includes('issue_write'), 'public GitHub MCP remains read-only with its original label');
ok(writes.length === 1 && writes[0].headers.Authorization === 'Bearer private-issue-test-token', 'local issue function chooses the dedicated private token');
ok(Object.keys(writes[0].body).sort().join(',') === 'body,title', 'the app sends no repo override, update action, state or assignees');
ok(!J(bot.gateway.requests).includes('private-issue-test-token'), 'private credential never enters Agentic API requests or results');
ok(bot.gateway.connections.length === 1, 'issue function continuation uses the same WebSocket');
ok(J(bot.calls.filter(c => c.m === 'chat.update').at(-1)).includes('/issues/1'), 'verified issue link survives a model answer that omits the URL');
ok(bot.calls.filter(c => c.m === 'chat.postMessage').every(c => c.a.thread_ts === bot.lastTs), 'issue receipt stays in the request thread');

await bot.dm('UMEM', 'open another issue');
ok(writes.length === 2, 'authorized members can also open issues from DMs');
bot.setMode('github-issue-malformed');
const before = bot.gateway.requests.length;
await bot.mention('UMEM', 'open an issue');
ok(writes.length === 3 && bot.gateway.requests.length === before + 2, 'malformed model output after creation does not replay the write');
ok(J(bot.calls.filter(c => c.m === 'chat.update').at(-1)).includes('/issues/3'), 'creation receipt survives malformed output');
bot.setMode('github-issue-failure');
await bot.mention('UMEM', 'open an issue');
ok(J(bot.calls.filter(c => c.m === 'chat.update').at(-1)).includes('/issues/4'), 'model failure preserves the confirmed issue link');
bot.setMode('github-issue');
rejected = true;
await bot.mention('UMEM', 'open an issue');
const failure = J(bot.calls.filter(c => c.m === 'chat.update').at(-1));
ok(failure.includes('GitHub rejected') && !failure.includes('The issue is ready') && !failure.includes('private-issue-test-token'), 'sanitized GitHub refusal overrides optimistic model text');

rejected = false;
bot.setMode('github-issue-image');
const file = { id: 'FSCREEN', name: 'screenshot.png', size: png.length, url_private: 'https://files.slack.com/screenshot.png' };
const imageRequest = bot.gateway.requests.length;
await bot.mention('UMEM', 'open a bug issue and attach this screenshot', undefined, [file]);
ok(downloads.length === 1 && downloads[0].headers.Authorization === 'Bearer xoxb-test-private-token', 'current Slack image is downloaded using only the Slack token');
ok(uploads.length === 1 && uploads[0].body.equals(png) && uploads[0].headers.Authorization === 'Bearer private-issue-test-token', 'image bytes are uploaded using only the private GitHub token');
ok(J(bot.gateway.requests[imageRequest].input).includes('Eligible GitHub issue attachment ID: image_1'), 'model receives a bound ID for the current image');
ok(writes.at(-1).body.body.includes('![Attached image 1](https://github.com/user-attachments/assets/test-image)') && !writes.at(-1).body.body.includes('files.slack.com'), 'new issue embeds the native GitHub asset');
ok(J(bot.calls.filter(c => c.m === 'chat.update').at(-1)).includes('with 1 image attachment'), 'Slack thread receives a confirmed attachment receipt');
const writeCount = writes.length;
const historyRequest = bot.gateway.requests.length;
bot.historyMessages.push({ user: 'UMEM', text: 'earlier screenshot', ts: '1500.000100', files: [file] });
await bot.mention('UMEM', 'open an issue and attach the old screenshot', '1500.000100');
ok(!J(bot.gateway.requests[historyRequest].input).includes('Eligible GitHub issue attachment ID:'), 'history images are not marked as eligible attachments');
ok(writes.length === writeCount && uploads.length === 1, 'a model attempting to upload a history image is rejected before upload or issue creation');
ok(J(bot.calls.filter(c => c.m === 'chat.update').at(-1)).includes('current Slack request'), 'requester is told to attach the image to the current message');
ok(!J(bot.gateway.requests).includes('private-issue-test-token') && !J(bot.gateway.requests).includes('xoxb-test-private-token'), 'neither credential enters model messages or function results');
bot.historyMessages.length = 0;

bot.setMode('complete');
await bot.mention('UVIEW', 'open an issue');
ok(!bot.gateway.requests.at(-1).tools.some(t => t.name === 'create_github_issue'), 'viewers do not receive the write function');
const accessFile = path.join(bot.dir, 'access.json');
const policy = JSON.parse(readFileSync(accessFile));
policy.botPeers = { UPEER: { botId: 'BPEER', role: 'member' } };
writeFileSync(accessFile, JSON.stringify(policy));
bot.users.UPEER = { is_bot: true, profile: { bot_id: 'BPEER' } };
bot.members.push('UPEER');
await bot.mention('UPEER', 'open an issue');
ok(!bot.gateway.requests.at(-1).tools.some(t => t.name === 'create_github_issue'), 'trusted bot peers cannot use the private write token');
policy.roles = { member: { createGithubIssues: false } };
writeFileSync(accessFile, JSON.stringify(policy));
await bot.mention('UMEM', 'open an issue');
ok(!bot.gateway.requests.at(-1).tools.some(t => t.name === 'create_github_issue'), 'revoked issue permission applies without restart');
rmSync(dir, { recursive: true, force: true });
finish();
