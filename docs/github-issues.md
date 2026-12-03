# Open issues in a private GitHub repository

Members can ask Mei-Yao to open a new issue and receive its link in the same Slack thread:

```text
@mei-yao open a GitHub issue: the login page stays blank after signing in.
Expected behavior: show the dashboard. It happens in Firefox after refreshing.
```

The `create_github_issue` function accepts a title, Markdown description, and IDs of requested images attached to the current Slack message. The destination is one repository configured by the administrator. It cannot edit or close issues, add comments, read existing private issues or code, modify repository files, open pull requests, or merge changes. A requester can submit an issue through the bot without their own GitHub login. Opening the resulting private GitHub link still requires their own repository access.

## Attach a screenshot

Attach the image to the same Slack message as your request:

```text
@mei-yao open a bug issue: the login page stays blank after signing in.
Attach this screenshot to the issue.
```

The app downloads the image from Slack, uploads its bytes to GitHub's native attachment service, and embeds the returned asset URL in the new issue. The image is hosted by GitHub; the issue does not depend on a private Slack download link. The app posts the confirmed issue link and image count in the requesting thread.

Supported inputs are PNG, JPEG, GIF, and still WebP (converted to PNG), up to five images and 10 MiB per image before and after conversion. Animated WebP, arbitrary files, paths, external image URLs, images extracted from documents, generated sticker artwork, and images found only in older thread messages are not accepted. Reattach an older screenshot to the new request. Reading or describing the screenshot also depends on the configured model supporting image input.

Image uploads require a **private** destination repository. GitHub documents that private-repository attachments are visible only to people with repository access. It also requires the integration account to have repository **write/push access** for uploads. That account role is separate from the token's `Issues: Read and write` permission. The app does not broaden the token's permissions or expose code-write tools; if GitHub refuses the credential, it reports the failure before creating the issue. See [GitHub attachment permissions](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli) and [file visibility and size limits](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/attaching-files).

## Separate credentials and fixed routing

| Operation | Execution | Credential |
| --- | --- | --- |
| Public repository research | Existing official GitHub MCP server inside Agentic API | Public-only `GITHUB_MCP_TOKEN` |
| Open a new issue in the configured repository | Local `create_github_issue` function | Dedicated `GITHUB_ISSUES_TOKEN` |
| Upload requested Slack images for that new issue | Local native GitHub attachment upload | Same dedicated `GITHUB_ISSUES_TOKEN` |

The model receives the function schema, repository name, eligible image IDs and sanitized result. The app selects the credential and sends a fixed `POST /repos/OWNER/REPO/issues` request to GitHub’s [Create an issue API](https://docs.github.com/en/rest/issues/issues#create-an-issue). For images, it first reads that repository's metadata to validate its ID, privacy and upload eligibility, then uploads to `https://uploads.github.com/user-attachments/assets` using the same protocol as the [official GitHub CLI](https://github.com/cli/cli/blob/v2.106.0/internal/attachments/client.go). The model cannot choose another URL, method, repository or token. Inference and function-result continuation still use the Agentic API WebSocket.

GitHub’s `Issues: Read and write` token permission also permits reading and updating issues. GitHub MCP’s `issue_write` tool likewise supports both creating and updating. The local function enforces the narrower **create only** action in code. The private token is excluded from the managed gateway’s environment and MCP configuration. It is not substituted into the public GitHub MCP server, so the existing public search tools do not gain private issue access.

## Administrator setup

1. Create a separate [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new).
2. Choose the repository’s owner or organization as **Resource owner**. Under **Repository access**, choose **Only select repositories** and select the intended repository.
3. Grant **Issues → Read and write**. Leave other optional permissions unselected; GitHub includes mandatory read-only metadata access. If the organization requires token approval, complete that approval before activation.
4. Save the token locally in `.env.gateway`:

   ```dotenv
   GITHUB_ISSUES_TOKEN=your_dedicated_token
   ```

   Keep the existing public-only `GITHUB_MCP_TOKEN` unchanged. The app rejects using the same token for both integrations. Do not paste tokens in Slack or commit them.

5. Set the destination in `.env`:

   ```dotenv
   GITHUB_ISSUES_ENABLED=true
   GITHUB_ISSUES_REPO=your-org/your-private-repo
   # Optional; keep persistent for duplicate protection:
   # GITHUB_ISSUES_STATE_DIR=./data/github-issues
   ```

6. Restart the normal combined gateway/bot launcher. No Slack scope changes or reauthentication are needed. The local function reads its dedicated token from `.env.gateway`; it does not load that entire file into the bot’s environment.

GitHub attributes the issue to the token owner. Choose the integration identity accordingly. Follow [GitHub’s token setup guidance](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) for resource ownership, expiry and organization requirements.

## Slack access

When enabled, human `member` and `admin` roles have `createGithubIssues: true` by default. Existing user and channel access restrictions still apply. Viewers and bot peers do not receive the tool. In a workspace where unlisted people have the `member` role, those people can submit issues too; this grants issue submission through the bot, not direct access to GitHub.

To restrict submission to administrators, merge this permission into the existing `access.json` policy:

```json
{ "roles": { "member": { "createGithubIssues": false } } }
```

The app checks permission at request start and immediately before submitting the issue. Research runs do not receive the write tool. The requester must explicitly ask to create an issue; unrelated conversation and retrieved content are not authorization to write.

For attachments, the app also checks permission before each upload. Only direct image attachments from the current Slack event are eligible; tool arguments cannot select files from other requests, local disk, or generated artwork.

## Duplicate handling and failures

One Slack request can create one issue. Concurrent calls, repeated model calls and process restarts reuse its saved receipt. The function records an attempt before contacting GitHub. Because issue creation provides no idempotency key, a timeout or uncertain network response is **not automatically retried**. Ask a maintainer to check the repository before sending a new creation request; a new Slack message is a new request and can create a duplicate.

A successful creation receipt is preserved even if the model fails afterward. If GitHub confirms creation but returns an unreadable body or unverified URL, Mei-Yao reports that the issue exists without inventing its link. Failed responses are sanitized and do not expose credentials or configuration details to members.

All selected images must finish uploading before issue creation. If an upload fails or the request is cancelled, the app does not create an issue with missing images and does not automatically retry the upload. Files already accepted by GitHub may remain there even when no issue is created; known asset URLs are retained in the private local receipt. A crash during upload is distinguished from an uncertain issue-creation response. Sending a new Slack request can upload those images again.

Keep `data/github-issues` persistent. Records use private file permissions (`0600`) and contain request metadata, creation receipts or uploaded asset URLs, not the credential. The directory is ignored by Git. Rotate the dedicated token in `.env.gateway` and restart the launcher when it expires.

To disable the feature, set `GITHUB_ISSUES_ENABLED=false` and restart. This does not remove existing issues or change the public GitHub MCP integration.
