---
name: add-app
description: Add an app to this Sideshelf store from a Git repository, a local folder, or finished files. Use when the user wants an app in the store, or gives a repository or project path to build. Finds out the project type and picks the builder, module and task.
---

# Add an app

1. `list_apps` with `include_archived: true`. If it is already there, change it with `update_app` (`archived: false` brings it back).
2. **Look at the project** before choosing. Its files decide:

| In the project | `builder` | Also set |
|---|---|---|
| `pubspec.yaml` with `flutter:` | `flutter` | `build_args` for flavours: `--release --flavor prod` |
| `capacitor.config.*` and `android/` | `gradle`, or `gradle-jdk21` from Capacitor 8 | |
| `android/` and `react-native` in `package.json` | `gradle` | |
| `gradlew` | `gradle` | |
| Java 21 asked for in `build.gradle*` or `gradle.properties` | `gradle-jdk21` | |

   - `gradle_module`: the module with `com.android.application`, usually `app`.
   - `gradle_task`: `assembleRelease`; with flavours, `assembleProdRelease`.
   - `default_ref`: the repository's default branch.
   - Capacitor and React Native from **git**: the store installs the packages, and for Capacitor also runs `build` and `cap sync`. The `android/` folder must be in the repository. From a **local** folder it runs only Gradle, so the packages must be installed there and `npx cap sync android` run first.
3. **Choose the source:** `git` for a repository, `local` for a folder on the store's computer, `upload` for finished files only.
   - Private repository: the store uses the Git access of the user it runs as. Prefer `git@…` with an SSH key. Never put a password in the address.
4. `add_app`, with a short `tagline` and a `category`.
5. Offer a first build (skill `release-app`). The first build fixes the package name and the signer for good, so check that the application id is the one the user wants. Examples such as `com.example.…` are a warning sign.

The project does not need a signing setup. The store signs the file itself and ignores the project's own release key. If people already have the app with another signature, tell the user: Android refuses the update unless the store uses that same key (`docs/configuration.md`, "Using your own key").

A `fastlane/metadata/android` folder fills the store page after every build. Otherwise use `update_app`, `set_icon` and `add_screenshot`.
