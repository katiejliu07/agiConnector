# AGI Connector

Run your own local chat app with ChatGPT, Claude, or both. Each installation uses connections set up by the person running it.

## Start the standalone app

1. Install [Node.js 24 or newer](https://nodejs.org/). For ChatGPT, install the [official Codex CLI](https://learn.chatgpt.com/docs/cli) and make sure `codex --version` works. On Windows, use the official standalone installation with `codex.exe` on your PATH, or point `AGICONNECTOR_CODEX_BIN` to that executable.
2. From this repository, start the app.

   ```sh
   npm start
   ```

3. Open the full launch URL printed in your terminal, including its session fragment, in a browser on the same computer.
4. Select **Connect ChatGPT** and complete the browser sign-in opened by Codex. For Claude, create your own [Claude Console API key](https://platform.claude.com/settings/keys), paste it into **Accounts**, and select **Connect**. Claude uses API billing for that key.
5. Choose a connected provider and send a message. Each provider has its own conversation, and **New chat** clears its conversation in the current tab.

The app listens on `127.0.0.1` and runs without Board, an Institute account, or PostgreSQL. The launch URL grants access to the local app for that server run. Keep it on your computer and avoid publishing the local port.

Codex keeps its sign-in under `~/.agiconnector/codex`, separate from the regular Codex profile. Disconnecting ChatGPT signs out of this app's profile. The Claude key stays in the server process's memory until you disconnect or stop the app. Conversations are held in the browser tab for the current page and prompts go to the selected provider.

Run `npm test` to verify the standalone app with simulated provider responses.

## Factory backend

The original Factory backend is also included. It handles authenticated projects, run admission, receipts, and project sharing. It creates its tables in the PostgreSQL database you configure on first startup.

1. Install Node.js 24 and create a fresh PostgreSQL database with a dedicated application role. Give the role permission to create tables in that database.
2. Copy `.env.example` to `.env` and set `FACTORY_DATABASE_URL` for your database. Set `FACTORY_ORIGIN` to the origin your clients will use and `FACTORY_PUBLIC_DIR` to the directory that contains your Factory frontend, if you serve one. The example origin and port are for local use.
3. Set `FACTORY_INSTITUTE_ME` to your Board/Institute session service on the same host. It must be an HTTP endpoint on `127.0.0.1` at `/api/me`. Factory forwards the session cookie and checks the account ID and Board utility grant returned by that service.

```sh
npm --prefix factory/backend ci --ignore-scripts
node --env-file=.env factory/backend/server.mjs
```

The API listens on loopback. `GET /factory/api/session` returns `401` without a session cookie and `200` with an authorized session. For a hosted installation, route the public origin to the loopback service through your proxy.

The Factory HTTP entry point runs its arithmetic worker. Its native command interface remains available for installations that integrate a compatible execution adapter. The standalone chat uses the provider connections described above.
