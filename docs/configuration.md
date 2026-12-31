# Settings

Settings live in `.env` in the store's folder, one `NAME=value` per line, without quotes. `node setup.js` creates the file. A variable in the environment wins over the file. Restart the store after a change.

## Names and addresses

| Setting | Default | Meaning |
|---|---|---|
| `STORE_NAME` | `Sideshelf` | The name people see |
| `SOURCE_URL` | this repository | The *Source code* link on the store and share pages. Changed the code? Point it to your version |
| `PUBLIC_BASE` | `http://localhost:8097` | The address phones use for the store page. Install links are made from it |
| `SHARE_BASE` | empty (off) | The public `https://` address that leads to `SHARE_PORT`, without a path |
| `PORT`, `HOST` | `8096`, `127.0.0.1` | Admin side. Keep it on this computer |
| `PUBLIC_PORT`, `PUBLIC_HOST` | `8097`, `127.0.0.1` | Store page and upload API. `0.0.0.0` opens it to your network (`setup.js --lan` does this) |
| `SHARE_PORT`, `SHARE_HOST` | `8098`, `127.0.0.1` | Share links |
| `ADMIN_HOSTS` | empty | Extra host names the admin side answers to, with commas: `store.example.com`. Needed behind a proxy |
| `PUBLIC_HOSTS` | empty | Extra names the store page answers to, with commas. `PUBLIC_BASE`, IP addresses and `.local` names always work |

## Secrets

| Setting | Default | Meaning |
|---|---|---|
| `ADMIN_TOKEN` | made by setup | Full access to the admin side. At least 32 characters. Changing it signs every browser out |
| `KEYSTORE_PASS` | made by setup | Password of the signing key |
| `KEYSTORE_PATH` | `data/keystore/store.jks` | The signing key. Its whole folder is shown to the signing container, so keep nothing else there |
| `KEY_ALIAS`, `KEY_PASS` | `store`, same as `KEYSTORE_PASS` | Set these to use a key you already have |

**Using your own key:** put its path, passwords and alias in `.env` before the first build. Setup does not make a key when the file already exists.

## Builds

| Setting | Default | Meaning |
|---|---|---|
| `BUILDER_MEMORY` | `7g` | Most memory a build may use. Large apps need it; less than `4g` is rarely enough |
| `BUILDER_CPUS` | empty (all) | Most processor cores a build may use, such as `4` |
| `BUILD_TIMEOUT_MIN` | `90` | A build is stopped after this many minutes |
| `BUILDER_PLATFORM` | `linux/amd64` | Leave it: Google ships the Android tools for x86-64 Linux only |
| `DOCKER_PREFIX` | `sideshelf` | Start of the names of images, volumes and containers. Give each store on one computer its own |

## Files

| Setting | Default | Meaning |
|---|---|---|
| `DATA_DIR` | `data` | Everything the store keeps: database, apps, logs, key |
| `MAX_ARTIFACT_BYTES` | `2147483648` | Largest upload (2 GB) |
| `APK_TOOLS` | `docker` | How APKs are read. Without Docker, the full path of an Android SDK `build-tools/<version>` folder; the store then takes uploads but cannot build |
| `ENV_FILE` | `.env` | Another settings file. Set it in the environment, not in the file |

## Google Play and App Store status

Optional. Once a day the store asks where your apps are published, and shows "Live on Google Play" or "in review" on their pages. It changes nothing there.

- **Google Play:** `PLAY_SA=/full/path/service-account.json`, a Google Cloud service account key. Invite its e-mail address in Play Console with permission to view app information. Apps are matched by package name, or by `play_package` when that differs.
- **App Store:** `ASC_KEY=/full/path/asc.json`, a file you write yourself:

  ```json
  { "key_id": "ABC123", "issuer_id": "00000000-0000-0000-0000-000000000000", "p8": "/full/path/AuthKey_ABC123.p8" }
  ```

  Apps are matched by `ios_bundle_id`, or else by package name.
