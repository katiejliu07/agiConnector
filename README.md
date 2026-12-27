# AGI Connector

This repository packages the Lambda Board workspace and Command backend from AGIFactory, with a local API for connecting your own AI accounts. It starts with a fresh SQLite database and its own provider profile on your computer.

## Start it locally

Install Node.js 24 or newer and clone this repository. No package install is needed for the local Board backend.

```sh
npm start
```

Leave that terminal running. The local API listens at `http://127.0.0.1:4396` by default. On Windows PowerShell, use `npm.cmd` if script execution blocks `npm`.

## Connect your AI

In a second terminal in the repository, choose either provider.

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

Board data and the separate Codex sign-in profile live under `~/.agiconnector/backend`. Set `AGICONNECTOR_HOME` to use a different directory. The Claude key stays in server memory until disconnect or shutdown. The API listens on loopback and is intended for local use. The hosted Board's driver, shared accounts, and Work or Talk relays are separate services.

## Verify

```sh
npm test
```

This runs the Board and Command tests plus the local gateway and provider tests. The provider tests use simulated responses.

The Factory service included in `factory/backend` has its own PostgreSQL and Institute session setup. It is independent of the local Board API described above. The `.env.example` file applies to Factory.
