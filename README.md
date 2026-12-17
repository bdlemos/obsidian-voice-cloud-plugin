# Voice Cloud Sync

**Your Local-First Obsidian vault, connected to WhatsApp (Meta Muse), Telegram, Claude, and ChatGPT** — works on **iOS**, **Android**, and **Desktop** even when your computer is off, with zero GitHub setup and end-to-end encrypted cloud relay (`AES-256-GCM`).

Website & managed cloud: **[getvoicecloud.app](https://getvoicecloud.app)**

---

## Features

- **Remote MCP Server (`OAuth 2.1 + Streamable HTTP`):** Connect **Meta Muse (WhatsApp)**, **Claude**, **ChatGPT**, **Cursor**, or any MCP client directly to your Obsidian vault via `https://getvoicecloud.app/mcp` — unlike localhost-only MCPs, it works from mobile even with your PC turned off.
- **Instant Telegram Capture Bot:** Send voice messages (up to 5 min on Pro), text notes, or photos/screenshots — approve folder routing in 1 tap (`✅ Save`, `✏️ Change folder`, `👁️ Preview`, `❌ Discard`) and receive optional Sunday Weekly Digests.
- **Vault-Aware Organization:** Suggests existing folders, inserts real `[[wikilinks]]` only for notes that exist in your vault, and supports clean root-level notes (`/`).
- **Context-Aware Smart Append (`vault.process()`):** Surgically appends content under the exact target heading (`## Section`) of an existing note without overwriting your edits.
- **Safe Non-Destructive Move (`v1.4.0+`):** Organizes and moves notes (e.g. Inbox triage) using Obsidian's native `fileManager.renameFile()`, automatically updating all `[[wikilinks]]` across your vault without ever deleting or overwriting files.
- **Optional Encrypted Vault Memory (RAG, Opt-In):** Delta-syncs changed `.md` files (SHA-256) encrypted per-user with `AES-256-GCM + HKDF` so you can ask questions about your entire vault from Telegram, WhatsApp (Meta Muse), Claude, or ChatGPT.
- **Mobile-First & Local-First (`isDesktopOnly: false`):** Plain `.md` files remain 100% yours on your device. No vendor lock-in.

---

## Setup

1. Install and enable **Voice Cloud Sync** from Obsidian Community Plugins.
2. Create a free account at **[getvoicecloud.app](https://getvoicecloud.app)** (or point to your self-hosted Cloudflare Worker).
3. Open **Settings → Voice Cloud Sync**, enter your **Server URL** (e.g. `https://obsidian-voice-cloud.second-brain-bot.workers.dev`), generate a one-time pairing code in your dashboard (or via `/conectar` in Telegram), paste it into **Pairing code**, and click **Connect**.
4. *(Optional)* Connect **Meta Muse (WhatsApp)** (`Client ID: meta-muse`), **Claude**, or **ChatGPT** from your dashboard using `https://getvoicecloud.app/mcp`.

---

## Network & Privacy Disclosure

This plugin connects to an external server **only after you explicitly configure a Server URL and pair your device**:

- **Outgoing requests:**
  - `POST /api/pair` — exchanges your one-time pairing code and device platform (`iPhone/iPad`, `Android`, or `Desktop`) for a device API token (stored server-side only as a SHA-256 hash).
  - `GET /api/notes/pending` (with `X-Plugin-Version`) — fetches approved notes or move operations waiting to be applied to your vault.
  - `POST /api/notes/ack` — confirms local delivery so the server immediately scrubs delivered note content.
  - `POST /api/vault-index` — sends **only folder paths and Markdown file paths** (never the contents of your existing notes) so routing and `[[wikilinks]]` match your real vault structure.
- **Optional AI Memory (opt-in, OFF by default):**
  - If you explicitly enable **Enable AI memory** in plugin settings, the plugin computes local SHA-256 hashes of Markdown files (skipping your configured **Excluded folders**) and sends only changed notes to `POST /api/rag/sync` so you can search and ask questions across your vault.
  - Note chunks and paths are encrypted at rest with per-user `AES-256-GCM + HKDF` (zero `notePath` stored in vector indexes), and you can purge all indexed data immediately via **Clear memory** in settings or `/limpar-memoria` in Telegram (`DELETE /api/rag/memory`).
- **Local-First:** By default, no existing note contents are ever uploaded by this plugin. You can disconnect at any time from plugin settings, your web dashboard, or `/revogar` in Telegram.

---

## License

MIT — see [LICENSE](./LICENSE).
