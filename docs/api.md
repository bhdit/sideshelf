# API

Two parts: an **upload API** for CI (tokens limited to named apps) and an **admin API** (the admin token). Answers are JSON; errors look like `{"error": "what went wrong"}`.

## Upload from CI

Make a token in the admin under *Upload tokens*, and keep it in your CI's secret settings. The API is on the store page's port, so the CI must be able to reach it: use a runner in your network, or a private network such as a VPN.

```sh
curl -fsS -X POST -H "Authorization: Bearer $STORE_TOKEN" -T app-release.apk \
  "http://store.local:8097/api/v1/apps/notes/builds?name=app-release.apk&key=$GITHUB_SHA"
```

`201` means it is published. `422` means the file was refused, and says why.

| Parameter | Meaning |
|---|---|
| `name` | File name with its extension. Required, it decides the kind of file |
| `key` | Your own id for this upload. Sending the same key and name again changes nothing, so retries are safe |
| `channel` | `stable` (default) or `beta`. Beta builds stay off the store page |
| `version_name`, `version_code` | For desktop files. Read from the file itself for `.apk` and `.ipa` |
| `notes` | What's new, up to 4,000 characters |
| `sha256` | Refuse the file when it does not match |
| `ref`, `commit` | Where it was built from, for your records |

**Let the store download it instead:** send JSON with the same fields and `artifact_url` (public `https://` only), plus `headers` if the address needs them. The answer is `202` with a `status_url` to ask.

| Call | What it does |
|---|---|
| `GET /api/v1/apps` | The apps this token may use, with their newest versions |
| `POST /api/v1/apps/<slug>/builds` | Upload, as above |
| `GET /api/v1/builds/<id>` | One build: `running`, `success` or `failed` with the `error` |
| `POST /api/v1/apps/<slug>/listing` | Store page: `short_description`, `full_description`, `changelog` with `version_code`, `screenshots` (base64) |

Rules: the package name and signer of an `.apk` or `.ipa` must match the app's first build, and a version code may not be lower than the newest one published. Desktop files and `.aab` are stored without checking who signed them.

## Store page from the project

After each build the store reads the project's [fastlane](https://docs.fastlane.tools/actions/supply/) folder, if there is one:

```
fastlane/metadata/android/en-US/
  short_description.txt          one line under the name
  full_description.txt           description
  changelogs/<version code>.txt  what's new (or default.txt)
  images/phoneScreenshots/*.png  screenshots, in name order
  images/featureGraphic.png      1024 x 500
fastlane/creative/ios/
  header_21x9.png                the wide picture on the home page and on top of the app's page
fastlane/screenshots/ios/en-US/  App Store screenshots
fastlane/previews/ios/en-US/     App Store preview videos (needs ffmpeg on the store's computer)
```

`header_21x9.png` makes the biggest difference: without it, the home page shows a plain colour.

## Store data

Open on the store page's port, for your own client or page.

| Call | What it does |
|---|---|
| `GET /api/store` | `{ apps, categories, generated_at }` |
| `GET /api/store/<slug>` | One app, plus `history` with older versions |
| `GET /api/apps/<slug>/latest` | Newest version, for an update check inside your app. `?platform=` `android` (default), `ios`, `macos`, `windows`, `linux`; `?channel=beta` |
| `GET /download/<slug>/latest.apk` | The newest APK |
| `GET /download/<slug>/<platform>/latest` | The newest file for a platform |
| `GET /download/build/<id>` | One build's file |
| `GET /i/<slug>` | The app's page, for links and QR codes |

An app has `slug`, `name`, `tagline`, `description`, `category`, `icon_url`, `accent`, `screenshots`, `package_name`, `version_name`, `version_code`, `size_bytes`, `updated_at`, `release_notes`, `apk_url`, `install_url`, `public_stores`, `media` and `platforms`.

An update check in your app: ask `latest`, compare `version_code` with your own, download `artifact_url`, check `sha256`.

## Admin API

On the admin port, with `Authorization: Bearer <ADMIN_TOKEN>`. The admin page and the MCP server use nothing else.

| Call | What it does |
|---|---|
| `GET /api/status` | Name, address, sharing on or off, connections |
| `GET /api/apps` · `POST /api/apps` | List (`?archived` for all) · add |
| `GET /api/apps/<slug>` · `PATCH` | One app with its builds · change it |
| `POST /api/apps/<slug>/build` | Build: `ref`, `channel`, `release_notes` |
| `POST /api/apps/<slug>/upload?name=` | Upload a file, with the parameters above |
| `POST /api/apps/<slug>/import` | Read the fastlane folder again |
| `POST` · `DELETE /api/apps/<slug>/icon` | Set the icon (PNG or WebP as the body) · use the app's own |
| `POST /api/apps/<slug>/screenshots` · `DELETE …/<name>` | Add · remove |
| `DELETE /api/apps/<slug>/identity/<android or ios>` | Forget the fixed package and signer, for a deliberate change of key |
| `GET /api/builds/<id>` · `…/log` · `POST …/cancel` | One build · its log · stop it |
| `GET /api/shares?app=<slug>` · `POST /api/shares` | Links · make one: `build_id`, `days` (7, 30, 90, 0 = no end), `one_time` |
| `POST /api/shares/<id>/revoke` | Switch a link off |
| `GET /api/tokens` · `POST` · `DELETE …/<id>` | Upload tokens: `name`, `apps` |
| `GET /api/audit` · `GET /api/identity` | Latest upload API calls · fixed packages and signers |
| `POST /api/sync` | Ask Google Play and the App Store now |

Fields of an app: `name`, `slug`, `source_type` (`git`, `local`, `upload`), `repo_url`, `source_path`, `default_ref`, `builder` (`gradle`, `gradle-jdk21`, `flutter`), `gradle_module`, `gradle_task`, `build_args`, `tagline`, `category`, `description`, `shareable`, `archived`, `play_package`, `ios_bundle_id`, `app_store_url`.
