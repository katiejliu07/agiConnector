# AGI Connector

This repository packages the Lambda Board frontend and the AGIFactory workspace and Command backend. A local Board starts with a green theme, a fresh SQLite database, and its own provider profile on your computer.

## Start it locally

Install Node.js 24 or newer and clone this repository. If you are updating an earlier checkout, stop its running server and pull the latest `main` first.

```sh
npm ci
npm start
```

Open the full Board link printed by `npm start` in a browser on the same computer. The default address is `http://127.0.0.1:4396/board/`. Keep the launch link on your computer and leave the terminal running. On Windows PowerShell, use `npm.cmd` if script execution blocks `npm`. Terminal uses the official [node-pty](https://github.com/microsoft/node-pty) dependency.

## Connect your AI

In the browser, open **Boards → Multiagent settings → Accounts**. Click **Add ChatGPT** or **Add Claude**, then select **Talk**. You can also connect from a second terminal with the commands below.

**ChatGPT.** Install the latest [official Codex CLI](https://learn.chatgpt.com/docs/cli). Check that `codex --version` works. On Windows use the standalone native executable, or set `AGICONNECTOR_CODEX_BIN` to its full path.

```sh
npm run ai -- connect chatgpt
npm run ai -- chat chatgpt "Say hello"
```

Finish the Codex sign-in in your own browser before sending a message.

**Claude.** Create a [Claude Console API key](https://platform.claude.com/settings/keys) and enter it at the hidden prompt. Requests use that key's Claude API billing.

```sh
npm run ai -- connect claude
npm run ai -- chat claude "Say hello"
```

Run `npm run ai -- accounts` to check both connections. Run `npm run ai -- disconnect chatgpt` or `npm run ai -- disconnect claude` to clear a connection from this backend.

## Use Board

- **Dashboard** supports local boards, drawing, search, and workspace persistence.
- **Talk** supports provider replies, Dot creation and forks, settings, stopping active replies, file attachments, and People chat between local browser tabs. The backend sends pasted text and supported image attachments to the selected provider. Code blocks can run on request in the Board's isolated browser runner.
- **Terminal** supports a local shell, a native Codex session using your local Codex profile, and a Claude API chat session. Open **Local shell** on the Terminal tab for the shell on your own computer.
- **Routing and Practices** save configuration in the local backend. Managed worker orchestration, Keep Working, shared boards, remote device pairing, and hosted plugins require their corresponding Board services. Web Preview is off.

## Use the API

Send the `sessionToken` from `~/.agiconnector/backend/endpoint.json` as the `X-Connector-Session` header. The file is created when you start the backend. Keep the token local to your own installation.

| Method and path | Purpose |
| --- | --- |
| `GET /board/api/health` | Check the original Board service |
| `GET /board/api/workspaces` | List local workspaces |
| `POST /board/api/workspaces/:id/register` | Register a workspace with `{"client":"local-client","board":{"name":"My Board"}}` |
| `GET /board/api/workspaces/:id` | Read the workspace snapshot |
| `POST /board/api/workspaces/:id/edit` | Apply the Board edit contract |
| `GET /board/api/workspaces/:id/events` | Subscribe to Board changes |
| `GET /api/accounts` | Check the local provider connections |
| `POST /api/connect/:provider` | Start ChatGPT sign-in with `{}` or connect Claude with a JSON `key` |
| `POST /api/disconnect/:provider` | Disconnect a provider with `{}` |
| `POST /api/chat` | Get a reply from a connected provider |

For `POST /api/chat` use `Content-Type: application/json` and send a request like this. Include earlier user and assistant messages to continue a conversation.

```json
{
  "provider": "chatgpt",
  "messages": [{ "role": "user", "content": "Say hello" }]
}
```

The Board workspace and Command routes retain the [AGIFactory backend contracts](https://github.com/katiejliu07/AGIFactory/blob/f3b344d5f5ec899066f66d1d89cbd128efd493e6/engineering/architecture-skeleton.md). To enable the Command host routes, supply your own random 32–128 character URL-safe token through `AGICONNECTOR_COMMAND_TOKEN` at startup, then use it in the standard `Authorization: Bearer` header alongside the local session header.

Board data, Talk transcripts, attachments, and the separate Codex sign-in profile live under `~/.agiconnector/backend`. Set `AGICONNECTOR_HOME` to use a different directory. The Claude key stays in server memory until disconnect or shutdown. The Board and API listen on loopback, using only credentials you connect to this installation.

## Verify

```sh
npm test
```

This runs the Board and Command tests plus the local gateway, attachment, Dot, and provider tests. The provider tests use simulated responses.

The Factory service included in `factory/backend` has its own PostgreSQL and Institute session setup. It is independent of the local Board API described above. The `.env.example` file applies to Factory.
