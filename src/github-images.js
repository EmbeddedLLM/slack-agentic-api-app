import sharp from 'sharp';

const maxImageBytes = 10 * 1024 * 1024;
export class GithubImageError extends Error {}

export function validateImageIds(ids = []) {
  if (!Array.isArray(ids) || ids.length > 5 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !/^image_[1-9][0-9]*$/.test(id))) {
    throw new GithubImageError('Select up to five distinct image IDs supplied with this Slack request. File paths and image URLs are not accepted.');
  }
  return ids;
}

export async function prepareGithubImages(ids, available) {
  const images = [];
  for (const id of ids) {
    const source = Object.hasOwn(available, id) && available[id];
    if (!source || !Buffer.isBuffer(source.buffer)) throw new GithubImageError(`Image ${id} is not an attachment in the current Slack request. Attach it to your message and ask again.`);
    if (!source.buffer.length || source.buffer.length > maxImageBytes) throw new GithubImageError('Each GitHub issue image must be at most 10 MiB.');
    let buffer = source.buffer, format;
    try {
      const metadata = await sharp(buffer, { limitInputPixels: 40000000, failOn: 'error' }).metadata();
      format = metadata.format;
      if (format === 'webp') {
        if ((metadata.pages || 1) > 1) throw new Error('Animated WebP is unsupported.');
        buffer = await sharp(buffer, { limitInputPixels: 40000000, failOn: 'error' }).png().toBuffer();
        format = 'png';
      }
    } catch { throw new GithubImageError('An attachment is not a supported image. Use PNG, JPEG, GIF, or a still WebP image.'); }
    if (!['png', 'jpeg', 'gif'].includes(format)) throw new GithubImageError('Use PNG, JPEG, GIF, or a still WebP image for issue attachments.');
    if (buffer.length > maxImageBytes) throw new GithubImageError('The converted image exceeds GitHub’s 10 MiB image limit. Send a smaller image.');
    // Names come from app-owned attachment IDs, never arbitrary paths or model text.
    images.push({ id, buffer, name: `${id}.${format === 'jpeg' ? 'jpg' : format}`, contentType: `image/${format}` });
  }
  return images;
}

async function json(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1000000) throw new Error('GitHub returned an oversized attachment response.');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

// Same native attachment protocol as GitHub CLI v2.106.0:
// https://github.com/cli/cli/blob/v2.106.0/internal/attachments/client.go
// No repository contents writes, CLI execution, browser cookies or public host.
export class GithubImageUploader {
  constructor({ repo, token }, { fetchImpl = fetch, timeoutMs = 60000 } = {}) {
    this.repo = repo;
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }
  async request(url, options, signal) {
    try { return await this.fetch(url, { ...options, redirect: 'error', headers: {
      Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'slack-agentic-api-app',
      ...options.headers,
    }, signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(this.timeoutMs)]) });
    } catch { throw new GithubImageError('The connection to GitHub failed or timed out.'); }
  }
  async repositoryId(signal) {
    const response = await this.request(`https://api.github.com/repos/${this.repo}`, { headers: { 'X-GitHub-Api-Version': '2026-03-10' } }, signal);
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new GithubImageError('GitHub could not verify the attachment destination. Ask the bot admin to check repository access.'); }
    let data;
    try { data = await json(response); } catch { throw new GithubImageError('GitHub could not verify the attachment destination.'); }
    if (!Number.isSafeInteger(data?.id) || data.id < 1 || typeof data.full_name !== 'string' || data.full_name.toLowerCase() !== this.repo.toLowerCase()) throw new GithubImageError('GitHub returned a different attachment destination.');
    if (data.private !== true) throw new GithubImageError('Slack image uploads are limited to the configured private repository.');
    if (data.archived || data.has_issues !== true) throw new GithubImageError('The destination repository cannot accept new issues.');
    if (data.permissions?.push === false) throw new GithubImageError('GitHub requires repository write access to upload issue images. Ask the bot admin to check the integration account.');
    return data.id;
  }
  async upload(repositoryId, image, signal) {
    const url = new URL('https://uploads.github.com/user-attachments/assets');
    url.search = new URLSearchParams({ name: image.name, content_type: image.contentType, repository_id: String(repositoryId) }).toString();
    const response = await this.request(url.href, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: image.buffer }, signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if ([401, 403, 404].includes(response.status)) throw new GithubImageError('GitHub refused the image upload. The integration account needs repository write access and a credential accepted by GitHub attachments.');
      throw new GithubImageError('GitHub could not upload the image. Check its size and try later if requests are being rate limited.');
    }
    try {
      const data = await json(response);
      const asset = new URL(data.url);
      if (asset.origin !== 'https://github.com' || asset.username || asset.password || asset.search || asset.hash ||
          !/^\/user-attachments\/assets\/[a-zA-Z0-9-]+$/.test(asset.pathname)) throw new Error('Unverified attachment URL.');
      return asset.href;
    } catch { throw new GithubImageError('GitHub did not return a verified attachment URL.'); }
  }
}
