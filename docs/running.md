# Running it for good

## Start at boot

The store must run as a user who may use Docker. Replace the paths and the user name; `which node` prints the path of Node.

**Linux (systemd):** `/etc/systemd/system/sideshelf.service`

```ini
[Unit]
Description=Sideshelf
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=you
WorkingDirectory=/home/you/sideshelf
ExecStart=/usr/bin/node server/index.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl enable --now sideshelf
journalctl -u sideshelf -f        # its log
```

**macOS (launchd):** `~/Library/LaunchAgents/sideshelf.plist`

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>sideshelf</string>
  <key>WorkingDirectory</key><string>/Users/you/sideshelf</string>
  <key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>server/index.js</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/you/sideshelf/data/store.log</string>
  <key>StandardErrorPath</key><string>/Users/you/sideshelf/data/store.log</string>
</dict></plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/sideshelf.plist
```

## HTTPS for the store page

Put any reverse proxy in front of port 8097 and set `PUBLIC_BASE` to the new address. With [Caddy](https://caddyserver.com):

```
apps.example.com {
    reverse_proxy 127.0.0.1:8097
}
```

The store page has no sign-in. On a name the internet can reach, everyone can install everything, so limit it to your network or VPN.

## Share links

People outside need a public `https://` address that leads to **port 8098 and nothing else**. That port only knows share links.

- **With Caddy:** `get.example.com { reverse_proxy 127.0.0.1:8098 }`
- **Without opening a port at home:** a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) with the service `http://localhost:8098`

Then set `SHARE_BASE=https://get.example.com` and restart. Never point a public name at port 8096.

## The admin side from another computer

An SSH tunnel is the simplest way, and nothing has to be opened:

```sh
ssh -N -L 8096:localhost:8096 you@server
```

Then <http://localhost:8096/admin> works on your computer. The MCP server works through the same tunnel, from a copy of this folder on your computer:

```sh
npm ci --prefix mcp
claude mcp add --scope user --env ADMIN_TOKEN=<the server's token> --transport stdio sideshelf -- node /full/path/to/sideshelf/mcp/server.mjs
```

`STORE_URL` sets another address. If the admin side is behind a proxy, add its name to `ADMIN_HOSTS`.

## Backup

Back up `.env` and the `data` folder. These parts cannot be made again:

- `.env` and `data/keystore/`: the signing key and its password
- `data/backup/`: a copy of the database, made daily, the last seven kept
- `data/artifacts/` and `data/media/`: the published files, icons and screenshots

`data/workspaces`, `data/out` and `data/logs` can be left out. To restore, stop the store, put the folders back, copy the newest `data/backup/store-<date>.db` to `data/store.db`, delete `data/store.db-wal` and `data/store.db-shm` if they are there, and start it.

## Updates

```sh
git pull
node setup.js        # keeps your settings and key
```

Then restart the store. `node setup.js --rebuild` also makes the builder images again, with newer Android tools; add `--builder flutter` for a newer Flutter.

## Remove it

Stop the store, then delete its images and volumes, and last the folder. Deleting the folder deletes your signing key.

```sh
docker image ls --filter reference='sideshelf-*'
docker volume ls --filter name=sideshelf-
```
