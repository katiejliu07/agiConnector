# AGI Connector

This repository packages the Lambda Board frontend and the AGIFactory workspace and Command backend. A local Board starts with a green theme, a fresh SQLite database, and its own AI connections on your computer.

## Start it locally

Install Node.js 24 or newer and clone this repository. If you are updating an earlier checkout, stop its running server and pull the latest `main` first.

```sh
npm ci
npm start
```

Open the full Board link printed by `npm start` in a browser on the same computer. The default address is `http://127.0.0.1:4396/board/`. Keep the launch link on your computer and leave the server running. After restarting the server, open the newly printed link to reconnect. On Windows PowerShell, use `npm.cmd` if script execution blocks `npm`. Terminal uses the official [node-pty](https://github.com/microsoft/node-pty) dependency.

## Connect your AI

In the browser, open **Boards → Multiagent settings → Accounts**. Connect the default ChatGPT or Claude API account, or use **Add ChatGPT** and **Add Claude API account** to create as many named profiles as you need. Each profile signs in separately. In **Talk**, open the Dot’s settings and choose **Model and effort** to select a named account for that Dot. For a native AI terminal, choose an account in the agent’s settings and select **Open with saved settings**.

You can keep ChatGPT and Claude connected in the same local installation. Dots and team workers can reuse a connected profile without signing in again. To use both providers in one team, name their connected profiles in your Talk request. Each request uses the credentials of its selected profile. Your GitHub login controls access to the repository and is separate from these AI connections.

Open an agent’s settings on the Dashboard to choose **ChatGPT**, **Claude API**, or **Claude Code** for its terminal. Choose a model, save, and select **Open with saved settings**. Claude API lists the models from your selected API account. Claude Code uses the Board’s subscription sign-in and accepts its model aliases. Every Dot has its own **Model and effort** selection for ChatGPT or Claude API. The main Dot’s selection is also used by Root to plan and summarize teams.

The commands below manage the original ChatGPT and Claude profiles from a second terminal.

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

**Claude subscription in Terminal.** Install the [official Claude Code CLI](https://code.claude.com/docs/en/quickstart) on the computer running AGI Connector. Board profiles require Claude Code 2.1.268 or newer. In **Accounts**, choose **Sign in with Claude** and complete Anthropic's browser sign-in for the selected Board. Each Board starts signed out and uses its own Claude Code configuration and credentials. Choose **Open Claude Code** to use that profile in the Board's Terminal. Choose **Disconnect** in the Claude Code card to close that Board's Claude Code terminals and sign out. If the executable is outside your `PATH`, set `AGICONNECTOR_CLAUDE_BIN` to its full path before starting the Board. On Windows, use the native executable. **Add Claude API account** connects a Claude Console API key for Board Talk and teams.

## Run a local team

1. Ask Dot in the main **Talk** conversation in plain English. For example, “Have one worker check the ingestion plan and another review the physics checks for our fusion dataset.” Dot uses the conversation to pick up follow-ups and can also delegate clearly scoped work that benefits from parallel analysis.
2. Attach files to your message to include them in the run. Workers inherit Root’s account and model unless you specify a different connected account or model. For example, “Use Research Claude with Claude Sonnet to review the physics checks, and use ChatGPT with GPT-6.2 Astra to review the ingestion plan.” A worker assigned to another account uses that account’s default model if you omit a model. The Dashboard records the account and model used for each assignment.
3. Open **Dashboard** to see workers linked to Root. Open a worker’s report to see its assignment and findings. Root posts the combined result in Talk. **Stop** in Talk cancels the run.

To start a hierarchy, give Root the roles and a goal in main **Talk**. For example, “Set up a hierarchy with a Researcher, a Coder, and a Thinker. Give each lead one subagent and have them review our CSV import plan for failure cases.” Root plans the branches using the main conversation. Each lead briefs its subagents, combines their findings, and reports to its parent. Subagents inherit their lead’s account and model unless you specify another. They receive their assignments, the current request, and its attachments. The Dashboard keeps the hierarchy with that run. In **Terminal → Agents**, select any node to open its terminal or use **Go to** to move up to its parent.

Root chooses the number of workers needed for the task, or uses the count you explicitly request, such as “Use two workers to compare the import and export plans.” AGI Connector has no fixed limit on team size or concurrent AI requests. Providers can still rate-limit a burst of requests, and a large team can use more of your machine’s resources. Worker reports show provider errors alongside successful findings.

The same `npm start` process runs these teams. Workers analyze the goal and attachment excerpts through the selected AI provider. A Talk message can supply up to 6,000 bytes of text excerpts and up to four supported images of 5 MiB each. The full uploads are available to download. Workers on Root’s account can also use earlier messages and attachments from the conversation. The workers’ reports and run history are stored locally.

## Use Board

- **Dashboard** supports local boards, drawing, search, and workspace persistence.
- **Talk** supports provider replies, Dot creation and forks, settings, stopping active replies, file attachments, and People chat between local browser tabs. The backend sends pasted text and supported image attachments to the selected provider. Code blocks can run on request in the Board's isolated browser runner.
- Dots on a Board can look up another Dot or leave it a note through Talk. Try **List Dots**, **What is Dot 2 working on?**, **Use the main context to summarize the project**, or **Tell Dot 2: Review the import assumptions.** You can also say **Share the main context with Dot 2**, **Read my Dot notes**, or **Reply to Dot 2: Thanks for the update.** Use the Dot's name if you renamed it. Notes are saved on that Board and supplied as background for the recipient's next model reply. The threads stay separate.
- **Terminal** opens a full-size agent workspace. Choose an agent from the picker or the tree. **Local shell** opens a native shell on the computer running AGI Connector and works before you connect an AI account.
- **Root with context** in Terminal and **Continue in Root terminal** in Talk open Root with its saved provider and workspace. The current conversation’s recent messages and the Dashboard’s agent roster are included automatically. The native CLIs receive the snapshot as an opening prompt. Claude API includes it with the first message you send. These shortcuts reuse the context session when the snapshot matches and open a fresh one after it changes. Team runs continue in the Board.
- A worker terminal shows the assignment and report for that run. **Sent prompts** shows the text Board sent for assignments, branch handoffs, and follow-ups recorded since this feature was added. The message box sends a follow-up to the selected worker using its account and model. A follow-up submitted while the worker is busy waits for its current assignment to finish. Follow-up conversation context stays with that worker for the current backend session.
- **Copy context** in Terminal gives you the current Board snapshot to paste into an AI prompt in your own terminal.
- **Routing and Practices** save configuration in the local backend. Hosted features such as Keep Working, shared boards, remote device pairing, and hosted plugins require their corresponding Board services. Web Preview is off.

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
| `GET /api/profiles` | List named profiles and their connection status |
| `POST /api/profiles` | Create a named profile with `provider` and `name` |
| `POST /api/profiles/:id/connect` | Connect ChatGPT with `{}` or Claude with a JSON `key` |
| `POST /api/connect/:provider` | Start ChatGPT sign-in with `{}` or connect Claude with a JSON `key` |
| `POST /api/disconnect/:provider` | Disconnect a provider with `{}` |
| `POST /api/chat` | Get a reply from a connected provider |

For `POST /api/chat` use `Content-Type: application/json` and send a request like this. Include earlier user and assistant messages to continue a conversation. Pass an optional `accountId` from `/api/profiles` to select a specific connection.

```json
{
  "provider": "chatgpt",
  "messages": [{ "role": "user", "content": "Say hello" }]
}
```

The Board workspace and Command routes retain the [AGIFactory backend contracts](https://github.com/katiejliu07/AGIFactory/blob/f3b344d5f5ec899066f66d1d89cbd128efd493e6/engineering/architecture-skeleton.md). To enable the Command host routes, supply your own random 32–128 character URL-safe token through `AGICONNECTOR_COMMAND_TOKEN` at startup, then use it in the standard `Authorization: Bearer` header alongside the local session header.

Board data, Talk transcripts, attachments, and separate Codex sign-in profiles live under `~/.agiconnector/backend`. Set `AGICONNECTOR_HOME` to use a different directory. Claude keys stay in server memory until disconnect or shutdown. Reconnect each Claude profile after a server restart. The Board and API listen on loopback, using only credentials you connect to this installation.

## Verify

```sh
npm test
```

This runs the Board and Command tests plus the local gateway, attachment, Dot, and provider tests. The provider tests use simulated responses.

The Factory service included in `factory/backend` has its own PostgreSQL and Institute session setup. It is independent of the local Board API described above. The `.env.example` file applies to Factory.
