---
name: setup-store
description: Install, start or repair this Sideshelf app store. Use when the user wants to set the store up, open it to their phone or network, run it at boot, add HTTPS, switch share links on, add the Flutter or Java 21 builder, or when the sideshelf MCP tools say the store does not answer.
---

# Set up the store

1. **Check what is needed.** `node --version` (22.13 or newer), `git --version`, `docker info`. If Docker is missing or not running, ask the user to install or start it.
2. **Run setup** from the repository's folder. It is safe to repeat and never replaces a setting or key.
   - This computer only: `node setup.js`
   - Phones on the same network too: `node setup.js --lan`. Say first that everyone on that network can then install every app.
   - Flutter apps: add `--builder flutter`. Projects that need Java 21: `--builder gradle-jdk21`.
   - The first run downloads 1 to 3 GB. Run it in the background and check on it.
3. **Start it:** `npm start`, in the background. It prints three addresses.
4. **Prove it works.** `store_status` answers. For a new store, add `samples/hello` (`add_app`, `source_type: local`, full path), `start_build`, then `wait_for_build` until `success`.
5. **Tell the user:**
   - the admin address, and that the sign-in is the `ADMIN_TOKEN` line in `.env`. Do not print the token or open the file into the conversation.
   - the phone address (`public_base` from `store_status`)
   - to back up `data/keystore/store.jks` and `.env` now. Without that key, installed apps can never be updated.

If the MCP tools are missing: `npm ci --prefix mcp`, then the user restarts the session and approves the `sideshelf` server.

**Staying on, HTTPS, share links, backup:** follow `docs/running.md`. Settings: `docs/configuration.md`. Restart the store after changing `.env`.

- Never put port 8096 on the internet. Share links need only 8098.
- Never delete `data/`, `.env` or the keystore, even to "start clean". If a fresh store is really wanted, move them aside and say where.
- "Cannot listen … EADDRINUSE": something else uses the port. Find out what before changing `PORT`, `PUBLIC_PORT` or `SHARE_PORT`.
