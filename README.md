# Voice Cloud Sync

Sync AI-organized voice messages, text notes, and photos/screenshots from Telegram directly into the folders of your vault — compatible with **iOS**, **Android**, and **Desktop**, with no GitHub setup required.

## Features

- **One-step pairing:** Connect your vault using a one-time pairing code generated via `/conectar` in Telegram.
- **Vault-aware routing:** Organizes incoming notes into your existing folders and connects real `[[wikilinks]]`.
- **Smart append:** Append new items to existing notes when requested, or create new notes safely without overwriting existing files.
- **Cross-platform:** Lightweight mobile-first plugin (`isDesktopOnly: false`) with automatic and manual sync.

## Setup

1. Install and enable **Voice Cloud Sync** from Community Plugins (or via BRAT using `bdlemos/obsidian-voice-cloud-plugin`).
2. Open **Settings → Voice Cloud Sync**.
3. Enter your **Server URL** (your self-hosted Cloudflare Worker or managed Voice Cloud endpoint).
4. Send `/conectar` to your Telegram bot, paste the pairing code into **Pairing code**, and select **Connect**.

## Network & Privacy Disclosure

This plugin connects to an external server **only after you explicitly configure a Server URL and pair your device**:

- **Outgoing requests:**
  - `POST /api/pair` — exchanges your one-time pairing code and device platform (`iPhone/iPad`, `Android`, or `Desktop`) for a device API token.
  - `GET /api/notes/pending` — fetches approved notes waiting to be written to your vault.
  - `POST /api/notes/ack` — confirms local delivery so the server purges the delivered note content and metadata.
  - `POST /api/vault-index` — sends **only folder paths and Markdown file paths** (never the contents of your existing notes) so the AI can suggest existing folders and valid `[[wikilinks]]`.
- **Optional AI Memory (opt-in, OFF by default):**
  - If you explicitly enable **Enable AI memory** in plugin settings, the plugin computes local SHA-256 hashes of Markdown files (skipping your configured **Excluded folders**) and sends only changed notes to `POST /api/rag/sync` so you can ask questions about your vault in Telegram.
  - Note chunks and paths are encrypted at rest with per-user AES-256-GCM, and you can purge all indexed data immediately via **Clear memory** in settings or `/limpar-memoria` in Telegram (`DELETE /api/rag/memory`).
- **Local-first:** By default, no existing note contents are ever uploaded by this plugin. You can disconnect at any time from plugin settings or revoke access via `/revogar` in Telegram.

## License

MIT — see [LICENSE](./LICENSE).
