# Open issues in a private GitHub repository

Members can ask Meow-AI to open a new issue and receive its link in the same Slack thread:

```text
@Meow-AI open a GitHub issue: the login page stays blank after signing in.
Expected behavior: show the dashboard. It happens in Firefox after refreshing.
```

The `create_github_issue` function accepts only a title and Markdown description. The destination is one repository configured by the administrator. It cannot edit or close issues, add comments, read existing private issues or code, modify files, open pull requests, or merge changes. A requester can submit an issue through the bot without their own GitHub login. Opening the resulting private GitHub link still requires their own repository access.

## Separate credentials and fixed routing

| Operation | Execution | Credential |
| --- | --- | --- |
| Public repository research | Existing official GitHub MCP server inside Agentic API | Public-only `GITHUB_MCP_TOKEN` |
| Open a new issue in the configured repository | Local `create_github_issue` function | Dedicated `GITHUB_ISSUES_TOKEN` |

The model receives only the function schema, repository name and sanitized result. The app selects the credential and sends a fixed `POST /repos/OWNER/REPO/issues` request to GitHub’s [Create an issue API](https://docs.github.com/en/rest/issues/issues#create-an-issue). The model cannot choose another URL, method, repository or token. Inference and function-result continuation still use the Agentic API WebSocket.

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

## Duplicate handling and failures

One Slack request can create one issue. Concurrent calls, repeated model calls and process restarts reuse its saved receipt. The function records an attempt before contacting GitHub. Because issue creation provides no idempotency key, a timeout or uncertain network response is **not automatically retried**. Ask a maintainer to check the repository before sending a new creation request; a new Slack message is a new request and can create a duplicate.

A successful creation receipt is preserved even if the model fails afterward. If GitHub confirms creation but returns an unreadable body or unverified URL, Meow-AI reports that the issue exists without inventing its link. Failed responses are sanitized and do not expose credentials or configuration details to members.

Keep `data/github-issues` persistent. Records use private file permissions (`0600`) and contain request metadata or creation receipts, not the credential. The directory is ignored by Git. Rotate the dedicated token in `.env.gateway` and restart the launcher when it expires.

To disable the feature, set `GITHUB_ISSUES_ENABLED=false` and restart. This does not remove existing issues or change the public GitHub MCP integration.
