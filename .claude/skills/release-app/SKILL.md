---
name: release-app
description: Publish a new version of an app in this Sideshelf store, by building it from source or uploading a finished file, and check that it is live. Use when the user says build, release, publish, ship, update or upload an app.
---

# Release a version

A successful `stable` build reaches people at once. Build only what the user asked for. If they want to try it first, use `channel: "beta"`, which stays off the store page.

1. `get_app`: note the newest `version_code` and the source.
2. **Check the version.** The new `version_code` must be higher, or phones do not offer the update. It is `versionCode` in `build.gradle*`, or the number after `+` in `pubspec.yaml`. If it was not raised, say so and offer to raise it in the project.
   - `git` apps build what is **pushed**, not what is on disk. `local` apps build the folder as it is, unsaved work included.
3. **Publish:**
   - from source: `start_build` with `release_notes`, then `wait_for_build` again and again until the status is `success`, `failed` or `canceled`
   - a finished file: `upload_build`. Desktop files need `version_name`.
4. **Write `release_notes`** for the people who use the app: one to three short lines about what changed for them, not commit messages.
5. **Check it is live:** `list_apps` shows the new version. Give the user the version and the page: `<public_base>/i/<slug>`.

If it failed, use the skill `fix-build`. Do not start the same build again without a change.

- Several apps: start them all. They wait in a queue and run one at a time.
- "Lower than the published": raise the version code. There is no way around it, phones refuse it too.
- "package … is not this app's package" or a different signer: stop and ask. It is either the wrong file or a changed key. Never reset an identity on your own.
