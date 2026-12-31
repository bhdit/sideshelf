---
name: share-app
description: Make, list or switch off a public download link for one build in this Sideshelf store. Use when the user wants to send an app to someone outside, asks for a one-time link, or wants to stop a link.
---

# Share a build

A link lets **anyone who has it** download the file. Make one only when the user asked to share, and only for the app they named.

1. `store_status`: `sharing` must be `true`. If not, it needs a public address first: `docs/running.md`, "Share links".
2. `get_app`: take the newest build with status `success` for the right platform. An iPhone or a Mac needs a different file from an Android phone.
3. `create_share_link`. Default: 7 days, one-time. A one-time link stops 30 minutes after the first download starts. For several people, use `one_time: false`.
4. Give the user the link. It is shown once and cannot be looked up again. Say when it stops.

When it is refused:
- **"contains a credential":** there is a password or key inside the app. No way around it, on purpose. Name the finding, help take it out of the project, and build again. The old key must be replaced, because it is in a file others may already have.
- **"could not be fully checked":** tell the user the reasons and ask. Pass `confirm_unscanned: true` only after they agree.
- **"Sharing is switched off for this app":** someone chose that. Ask before changing `shareable`.

To stop a link: `list_share_links`, then `revoke_share_link`. That is final. Files already downloaded stay with the people who have them.
