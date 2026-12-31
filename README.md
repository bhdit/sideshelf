# Sideshelf

Your own app store. Point it at a project, and it builds, signs, hosts and shares the app from one small server you run yourself.

![The store on a phone: the home page, an app's page, and its screenshots](docs/store.jpg)

- **Builds** Android apps from a Git repository or a local folder: native, Flutter, React Native, Capacitor
- **Signs** them with your key, in a separate container your project's build scripts never touch
- **Hosts** them on a clean store page: open it on your phone, tap Install
- **Accepts finished files** too: `.apk` `.aab` `.ipa` `.dmg` `.pkg` `.app.zip` `.exe` `.msi` `.msix` `.AppImage` `.deb`
- **Shares** one build with someone outside through a link that can stop after one download
- **Runs by AI**: an MCP server with 20 tools and five ready-made skills are included

The server has no npm dependencies and keeps its data in one folder.

**Free and open source**, under the [AGPL-3.0](LICENSE). Improvements are welcome: see [Contributing](CONTRIBUTING.md).

## Quick start

You need [Node.js](https://nodejs.org) 22.13 or newer, Git, and [Docker](https://docs.docker.com/get-docker/) running. macOS or Linux; on Windows use WSL 2. Allow about 10 GB of disk (25 GB for Flutter) and 8 GB of memory for builds.

```sh
git clone https://github.com/bhdit/sideshelf.git
cd sideshelf
node setup.js --lan     # settings, signing key, Android builder (downloads 1 to 3 GB once)
npm start
```

1. Open <http://localhost:8096/admin> and sign in with the `ADMIN_TOKEN` from the `.env` file.
2. **Add app** → *Folder on this computer* → the full path of `samples/hello` → **Build**. It takes a minute or two the first time.
3. On your phone, on the same Wi-Fi, open the *Phones* address that setup printed. Tap **Install**.

Leave out `--lan` to keep the store page on this computer only.

> [!IMPORTANT]
> Back up `data/keystore/store.jks` and `.env` now. Android only accepts updates signed with the same key. Lose it, and everyone has to uninstall and start again.

**Flutter, or a project that needs Java 21?** Prepare that builder once:

```sh
node setup.js --builder flutter
node setup.js --builder gradle-jdk21
```

## Let AI run it

Open this folder in [Claude Code](https://code.claude.com). It finds the MCP server and the skills by itself; approve the server once. Then ask in plain words:

> Add my app from https://github.com/me/notes and build it.
>
> The last build failed. Find out why and fix it.
>
> Give me a one-time link to the newest Notes build.

| Skill | What it does |
|---|---|
| `setup-store` | Installs the store, opens it to your phone, keeps it running |
| `add-app` | Looks at a project, picks the right settings, registers it |
| `release-app` | Builds or uploads a version and checks that it is live |
| `share-app` | Makes a link for one person, and switches links off |
| `fix-build` | Reads the log, finds the real error, fixes the cause |

**From any other folder**, or with another assistant that speaks MCP over stdio:

```sh
claude mcp add --scope user sideshelf -- node /full/path/to/sideshelf/mcp/server.mjs
```

```json
{ "mcpServers": { "sideshelf": { "command": "node", "args": ["/full/path/to/sideshelf/mcp/server.mjs"] } } }
```

It reads the address and admin token from the store's own `.env`. The assistant can do what the admin page can: publish, change and archive apps. Deleting files or signing keys is not among the tools.

## How it works

![The admin side: every app with its version, and buttons to build, upload and edit](docs/admin.jpg)

```mermaid
flowchart LR
  you["You, or your AI"] -->|admin token| admin["Admin :8096<br>this computer only"]
  ci["CI"] -->|upload token| store
  admin --> build["Build container<br>source, no key"]
  build --> sign["Signing container<br>key, no network"]
  sign --> data[("data/")]
  data --> store["Store page :8097<br>your network"]
  data --> share["Share links :8098<br>the internet, if you want"]
```

What someone can reach depends on the port, not on a check that could be missed:

| Port | Who it is for | Sign-in |
|---|---|---|
| 8096 | You: admin page, admin API, MCP | `ADMIN_TOKEN` |
| 8097 | Phones on your network: browse, install. CI: upload | none to browse, upload token to send |
| 8098 | Share links only | the link itself |

The store page has **no sign-in**: everyone who can reach port 8097 can install every app on it. Keep it on your home network or a VPN, and use share links for people outside.

## Security

- The signing key is never in the container that runs your project's code. Signing happens in a second container without network.
- The first build fixes an app's package name and signer. A later file that differs is refused, and no other app can take that name.
- Upload tokens work only for the apps you name. Tokens and share links are stored as hashes and shown once.
- Before a file is shared, it is searched for well-known kinds of API keys and private keys. If one is found, there is no link. It cannot find every secret.
- A build still **runs the project's code**, with internet access. It can change a local source folder, and all projects share one Gradle cache, so a bad project can affect the builds of others. Only build projects you trust. To empty the cache: `docker volume rm sideshelf-gradle-cache sideshelf-pub-cache`.

Found a hole? Please report it privately, through *Security → Report a vulnerability* on GitHub.

## Good to know

- `.ipa` files can only be added when the store runs on macOS, and must already be signed. iPhones install from the page only over HTTPS.
- Desktop files are stored as they are. The store does not check who signed them.
- Native Android, Flutter and Capacitor builds are tested from start to finish with small new projects. React Native is not tested yet: please report what breaks.
- Builds run one at a time. On ARM computers the Android tools run emulated, which is slower.
- The store runs next to Docker, not inside it: it starts the build containers itself.

## More

- [Running it for good](docs/running.md): start at boot, HTTPS, share links, backup, updates
- [Settings](docs/configuration.md): everything `.env` understands
- [API](docs/api.md): uploads from CI, store data, update checks, and how to give an app a rich page

The apps in the pictures are invented; their art was made with AI.

## Working on it

```sh
npm test                               # server
npm ci --prefix mcp && npm test --prefix mcp   # MCP server
node server/test/e2e.mjs gradle samples/hello   # a real build, with the store running
```

`AGENTS.md` explains how the code is laid out, for people and AI alike.

## Licence

Copyright 2026 BHDIT S.R.L.

[GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). In short:

- Use it, change it and share it, at home or at work.
- If you give Sideshelf or a changed version to others, give them its source code under the same licence.
- If others use your changed version over a network, offer them its source too. Set `SOURCE_URL` to where your code is, and the store and share pages link to it.
- The apps you build and host with it keep their own licence.

The licence text decides; this is only a summary.
