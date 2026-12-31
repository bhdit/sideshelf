# Sideshelf

A self-hosted app store: builds, signs, hosts and shares apps. Node 22.13+, no npm dependencies in the server, SQLite through `node:sqlite`, Docker only for builds.

## Two kinds of work

- **Running the store** (apps, builds, links): use the `sideshelf` MCP tools and the skills in `.claude/skills/`. If the tools are missing, the admin API does the same: `docs/api.md`.
- **Changing its code:** the rest of this file.

## Commands

```sh
node setup.js            # settings, key, builder image, MCP packages; safe to repeat
npm start                # admin :8096, store page :8097, share links :8098
npm test                 # server tests, no Docker needed
npm test --prefix mcp    # starts a real store and talks MCP to it
```

## Where things are

| Path | What |
|---|---|
| `server/index.js` | The three listeners and all routes |
| `server/auth.js` | Admin token, cookie, checks against other websites |
| `server/api.js`, `artifact.js` | Uploads: tokens, receiving, checking, publishing |
| `server/build-runner.js` | Build, sign, publish |
| `server/share.js`, `scan.js` | Share links and the search for secrets |
| `server/storefront.js`, `fastlane.js`, `media.js` | What the store page shows |
| `server/web/` | The pages: plain HTML and JavaScript, no build step |
| `schema/schema.sql` | Tables and the triggers that guard them |
| `builder/` | Docker images: `gradle`, `gradle-jdk21`, `flutter` |
| `mcp/server.mjs` | MCP tools; each one is a call to the admin API |

## Rules that must hold

- The project's build container never gets the signing key or its password. Signing is a second container with `--network none`.
- Read results only from the `signed` folder, never from the one the project could write to.
- Admin routes never exist on the public port; the share port knows only `/s/…`.
- Package and signer are fixed by the first build, in database triggers. Do not move that check into JavaScript.
- Secrets never reach a log, a command line or an error message. Pass them to Docker by name (`-e KEYSTORE_PASS`).
- Never print, commit or copy `.env` or `data/`.
- No npm dependencies in `server/`. The MCP server has two.
- A new admin route needs: a test, a line in `docs/api.md`, and an MCP tool if an assistant would use it.
