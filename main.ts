import {
  App,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  normalizePath,
  requestUrl,
} from "obsidian";

interface VoiceCloudSettings {
  apiUrl: string;
  apiToken: string;
  autoSyncMinutes: number;
  ragEnabled: boolean;
  ragExcludedFolders: string;
  ragSyncedHashes: Record<string, string>;
}

const DEFAULT_SETTINGS: VoiceCloudSettings = {
  apiUrl: "",
  apiToken: "",
  autoSyncMinutes: 5,
  ragEnabled: false,
  ragExcludedFolders: "",
  ragSyncedHashes: {},
};

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface PendingNotePayload {
  id: string;
  target_path: string;
  title: string;
  markdown_content: string;
  write_mode?: "create" | "append";
  created_at: string;
}

export default class VoiceCloudSyncPlugin extends Plugin {
  settings: VoiceCloudSettings = { ...DEFAULT_SETTINGS };
  private syncIntervalId: number | null = null;

  async onload() {
    await this.loadSettings();

    this.addRibbonIcon("cloud-download", "Sync Voice Cloud notes", async () => {
      await this.syncNow(true);
    });

    this.addCommand({
      id: "sync-now",
      name: "Sync notes now",
      callback: async () => {
        await this.syncNow(true);
      },
    });

    this.addSettingTab(new VoiceCloudSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      if (this.isConfigured()) {
        void this.syncNow(false);
      }
      this.setupAutoSync();
    });
  }

  onunload() {
    this.clearAutoSync();
  }

  isConfigured(): boolean {
    return Boolean(this.settings.apiUrl.trim() && this.settings.apiToken.trim());
  }

  private clearAutoSync() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
  }

  setupAutoSync() {
    this.clearAutoSync();
    if (this.settings.autoSyncMinutes > 0 && this.isConfigured()) {
      const ms = this.settings.autoSyncMinutes * 60 * 1000;
      this.syncIntervalId = this.registerInterval(
        window.setInterval(() => {
          void this.syncNow(false);
        }, ms)
      );
    }
  }

  async pairWithCode(code: string): Promise<boolean> {
    const baseUrl = this.settings.apiUrl.trim().replace(/\/+$/, "");
    if (!baseUrl) {
      new Notice("Enter your server URL before connecting.");
      return false;
    }

    const deviceName = Platform.isIosApp
      ? "iPhone/iPad"
      : Platform.isAndroidApp
        ? "Android"
        : "Desktop";

    try {
      const res = await requestUrl({
        url: `${baseUrl}/api/pair`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim(), deviceName }),
        throw: false,
      });

      const pairData = res.json as { apiToken?: string; error?: string } | undefined;
      if (res.status !== 200 || !pairData?.apiToken) {
        new Notice(pairData?.error || "Invalid or expired pairing code.");
        return false;
      }

      this.settings.apiToken = pairData.apiToken;
      await this.saveSettings();
      this.setupAutoSync();

      new Notice("Connected to Voice Cloud Sync.");
      await this.syncNow(true);
      return true;
    } catch {
      new Notice("Connection error while pairing.");
      return false;
    }
  }

  async disconnect() {
    this.settings.apiToken = "";
    this.clearAutoSync();
    await this.saveSettings();
    new Notice("Disconnected from Voice Cloud Sync.");
  }

  async syncNow(showNotice: boolean) {
    if (!this.isConfigured()) {
      if (showNotice) new Notice("Connect Voice Cloud Sync in settings first.");
      return;
    }

    const baseUrl = this.settings.apiUrl.trim().replace(/\/+$/, "");
    const headers = {
      Authorization: `Bearer ${this.settings.apiToken}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Fetch pending notes from server
      const pendingRes = await requestUrl({
        url: `${baseUrl}/api/notes/pending`,
        method: "GET",
        headers,
        throw: false,
      });

      if (pendingRes.status === 401) {
        if (showNotice) new Notice("Connection expired. Pair again with /conectar.");
        return;
      }

      if (pendingRes.status !== 200) {
        if (showNotice) new Notice("Failed to fetch pending notes.");
        return;
      }

      const pendingData = pendingRes.json as { notes?: PendingNotePayload[] } | undefined;
      const notes: PendingNotePayload[] = Array.isArray(pendingData?.notes) ? pendingData.notes : [];
      const ackIds: string[] = [];

      for (const note of notes) {
        const finalPath =
          note.write_mode === "append"
            ? await this.appendOrCreateNote(note.target_path, note.markdown_content)
            : await this.saveNoteSafely(note.target_path, note.markdown_content);
        if (finalPath) {
          ackIds.push(note.id);
        }
      }

      // 2. Acknowledge delivery so server purges note content
      if (ackIds.length > 0) {
        await requestUrl({
          url: `${baseUrl}/api/notes/ack`,
          method: "POST",
          headers,
          body: JSON.stringify({ ids: ackIds }),
          throw: false,
        });
        new Notice(`Synced ${ackIds.length} new note(s).`);
      } else if (showNotice) {
        new Notice("Up to date. No pending notes.");
      }

      // 3. Upload lightweight folder/note path index (no note content)
      await this.uploadVaultIndex(baseUrl, headers);

      // 4. Optional opt-in RAG delta sync (only when explicitly enabled by user)
      if (this.settings.ragEnabled) {
        await this.syncRagDelta(baseUrl, headers, showNotice);
      }
    } catch {
      if (showNotice) new Notice("Error syncing with Voice Cloud.");
    }
  }

  async clearRagMemory() {
    if (!this.isConfigured()) return;
    const baseUrl = this.settings.apiUrl.trim().replace(/\/+$/, "");
    const res = await requestUrl({
      url: `${baseUrl}/api/rag/memory`,
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${this.settings.apiToken}`,
        "Content-Type": "application/json",
      },
      throw: false,
    });
    this.settings.ragSyncedHashes = {};
    await this.saveSettings();
    if (res.status === 200) {
      new Notice("Cloud AI memory cleared.");
    } else {
      new Notice("Local sync state reset.");
    }
  }

  private async syncRagDelta(baseUrl: string, headers: Record<string, string>, showProgress: boolean) {
    const excluded = this.settings.ragExcludedFolders
      .split(",")
      .map((f) => normalizePath(f.trim()).toLowerCase())
      .filter(Boolean);

    const isExcluded = (filePath: string): boolean => {
      const lower = filePath.toLowerCase();
      return excluded.some((folder) => lower === folder || lower.startsWith(`${folder}/`));
    };

    const currentFiles = this.app.vault.getMarkdownFiles().filter((f) => !isExcluded(f.path));
    const currentPathSet = new Set(currentFiles.map((f) => f.path));
    const hashes = { ...this.settings.ragSyncedHashes };

    const deletes = Object.keys(hashes).filter((p) => !currentPathSet.has(p));
    const toUpsert: Array<{ path: string; hash: string; content: string }> = [];

    for (const file of currentFiles.slice(0, 500)) {
      const content = await this.app.vault.cachedRead(file);
      if (!content.trim()) continue;
      const hash = await sha256Hex(content);
      if (hashes[file.path] !== hash) {
        toUpsert.push({ path: file.path, hash, content });
      }
    }

    if (deletes.length === 0 && toUpsert.length === 0) return;

    const total = toUpsert.length;
    const progressNotice =
      showProgress && total > 0 ? new Notice(`Indexing AI memory: 0/${total} notes...`, 0) : null;
    const startTime = Date.now();
    let processed = 0;

    // Enviar deleções + lotes de até 5 notas alteradas com pausa entre lotes (respeita RPM/TPM do Gemini)
    let pendingDeletes = deletes;
    for (let i = 0; i < Math.max(1, total); i += 5) {
      const batch = toUpsert.slice(i, i + 5);
      if (batch.length === 0 && pendingDeletes.length === 0) break;

      const res = await requestUrl({
        url: `${baseUrl}/api/rag/sync`,
        method: "POST",
        headers,
        body: JSON.stringify({ upserts: batch, deletes: pendingDeletes }),
        throw: false,
      });

      if (res.status === 429 || res.status !== 200) {
        progressNotice?.hide();
        if (showProgress) {
          new Notice(
            res.status === 429
              ? `AI memory paused (rate limit): ${processed}/${total} synced — resumes next sync.`
              : `AI memory sync stopped at ${processed}/${total} notes.`
          );
        }
        return;
      }

      for (const d of pendingDeletes) {
        delete hashes[d];
      }
      for (const item of batch) {
        hashes[item.path] = item.hash;
      }
      pendingDeletes = [];
      processed += batch.length;
      this.settings.ragSyncedHashes = hashes;
      await this.saveSettings();

      if (progressNotice && processed < total) {
        const elapsedSec = (Date.now() - startTime) / 1000;
        const rate = processed / Math.max(elapsedSec, 0.5);
        const remainingSec = Math.max(1, Math.round((total - processed) / rate));
        const eta = remainingSec >= 60 ? `~${Math.ceil(remainingSec / 60)}m left` : `~${remainingSec}s left`;
        progressNotice.setMessage(`Indexing AI memory: ${processed}/${total} notes (${eta})`);
      }

      if (i + 5 < total) {
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
      }
    }

    progressNotice?.hide();
    if (showProgress && processed > 0) {
      new Notice(`AI memory synced: ${processed} note(s) indexed.`);
    }
  }

  private validateSafeNotePath(rawPath: string): string | null {
    if (!rawPath || typeof rawPath !== "string" || rawPath.includes("\0")) return null;
    const rawTrimmed = rawPath.trim();
    if (!rawTrimmed || rawTrimmed.startsWith("/") || rawTrimmed.startsWith("\\")) return null;
    if (rawTrimmed.split(/[\\/]+/).some((seg) => seg === ".." || seg === "." || seg.startsWith("."))) {
      return null;
    }
    const normalized = normalizePath(rawTrimmed);
    if (!normalized || normalized.startsWith("/") || !/\.md$/i.test(normalized)) {
      return null;
    }
    const segments = normalized.split("/");
    if (segments.some((seg) => !seg || seg === ".." || seg === "." || seg.startsWith("."))) {
      return null;
    }
    return normalized;
  }

  private async appendOrCreateNote(rawPath: string, content: string): Promise<string | null> {
    const normalized = this.validateSafeNotePath(rawPath);
    if (!normalized) {
      return null;
    }
    let existing = this.app.vault.getAbstractFileByPath(normalized);

    if (!(existing instanceof TFile)) {
      const targetBase = (normalized.split("/").pop() || normalized).replace(/\.md$/i, "").toLowerCase();
      existing =
        this.app.vault
          .getMarkdownFiles()
          .find((f) => f.basename.toLowerCase() === targetBase) || null;
    }

    if (existing instanceof TFile) {
      await this.app.vault.append(existing, `\n\n${content}`);
      return existing.path;
    }

    return this.saveNoteSafely(normalized, content);
  }

  private async saveNoteSafely(rawPath: string, content: string): Promise<string | null> {
    const normalized = this.validateSafeNotePath(rawPath);
    if (!normalized) {
      return null;
    }
    const parts = normalized.split("/");
    const folderPath = parts.slice(0, -1).join("/");

    if (folderPath) {
      await this.ensureFolderExists(folderPath);
    }

    let finalPath = normalized;
    if (this.app.vault.getAbstractFileByPath(finalPath)) {
      const base = finalPath.replace(/\.md$/, "");
      finalPath = `${base}-${Date.now()}.md`;
    }

    await this.app.vault.create(finalPath, content);
    return finalPath;
  }

  private async ensureFolderExists(folderPath: string) {
    const segments = folderPath.split("/").filter(Boolean);
    let current = "";
    for (const seg of segments) {
      current = current ? `${current}/${seg}` : seg;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (!existing) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private async uploadVaultIndex(baseUrl: string, headers: Record<string, string>) {
    const folders: string[] = [];
    const notes: string[] = [];

    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (file instanceof TFolder) {
        if (file.path && file.path !== "/" && !file.path.startsWith(".")) {
          folders.push(file.path);
        }
      } else if (file.path.endsWith(".md")) {
        notes.push(file.path);
      }
    }

    await requestUrl({
      url: `${baseUrl}/api/vault-index`,
      method: "POST",
      headers,
      body: JSON.stringify({
        folders: folders.slice(0, 500),
        notes: notes.slice(0, 2000),
      }),
      throw: false,
    });
  }

  async loadSettings() {
    const saved = (await this.loadData()) as Partial<VoiceCloudSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class VoiceCloudSettingTab extends PluginSettingTab {
  plugin: VoiceCloudSyncPlugin;
  private pairingCode = "";

  constructor(app: App, plugin: VoiceCloudSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Connection").setHeading();

    const statusText = this.plugin.isConfigured()
      ? "Status: connected"
      : "Status: not connected — send /conectar to your Telegram bot to generate a pairing code.";
    containerEl.createEl("p", { text: statusText });

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Base URL of your Voice Cloud server (for example, your Cloudflare Worker URL).")
      .addText((text) =>
        text
          .setPlaceholder("https://your-worker.workers.dev")
          .setValue(this.plugin.settings.apiUrl)
          .onChange(async (value) => {
            this.plugin.settings.apiUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Pairing code")
      .setDesc("Send /conectar in Telegram, paste the one-time code here, and select Connect.")
      .addText((text) =>
        text.setPlaceholder("Example: 8492-XK").onChange((value) => {
          this.pairingCode = value;
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Connect")
          .setCta()
          .onClick(async () => {
            const ok = await this.plugin.pairWithCode(this.pairingCode);
            if (ok) this.display();
          })
      );

    new Setting(containerEl).setName("Sync").setHeading();

    new Setting(containerEl)
      .setName("Auto-sync interval")
      .setDesc("Minutes between automatic syncs (set to 0 to disable).")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.autoSyncMinutes))
          .onChange(async (value) => {
            const parsed = parseInt(value, 10);
            this.plugin.settings.autoSyncMinutes = isNaN(parsed) || parsed < 0 ? 5 : parsed;
            await this.plugin.saveSettings();
            this.plugin.setupAutoSync();
          })
      );

    if (this.plugin.isConfigured()) {
      new Setting(containerEl)
        .setName("Manual sync")
        .setDesc("Fetch pending notes and refresh your vault folder index.")
        .addButton((btn) =>
          btn.setButtonText("Sync now").onClick(async () => {
            await this.plugin.syncNow(true);
          })
        );

      new Setting(containerEl).setName("AI memory (opt-in)").setHeading();

      new Setting(containerEl)
        .setName("Enable AI memory")
        .setDesc("Opt-in: syncs changed Markdown notes (delta via SHA-256) so you can ask questions about your vault in Telegram.")
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.ragEnabled).onChange(async (value) => {
            this.plugin.settings.ragEnabled = value;
            await this.plugin.saveSettings();
            if (!value) {
              await this.plugin.clearRagMemory();
            }
            this.display();
          })
        );

      if (this.plugin.settings.ragEnabled) {
        new Setting(containerEl)
          .setName("Excluded folders")
          .setDesc("Comma-separated folder paths to never sync to AI memory (for example: Private, Templates).")
          .addText((text) =>
            text
              .setPlaceholder("Private, Templates")
              .setValue(this.plugin.settings.ragExcludedFolders)
              .onChange(async (value) => {
                this.plugin.settings.ragExcludedFolders = value;
                await this.plugin.saveSettings();
              })
          );

        new Setting(containerEl)
          .setName("Clear cloud memory")
          .setDesc("Delete all indexed note chunks from the server immediately.")
          .addButton((btn) =>
            btn
              .setButtonText("Clear memory")
              .setWarning()
              .onClick(async () => {
                await this.plugin.clearRagMemory();
              })
          );
      }

      new Setting(containerEl)
        .setName("Disconnect device")
        .setDesc("Remove the stored API token from this vault.")
        .addButton((btn) =>
          btn
            .setButtonText("Disconnect")
            .setWarning()
            .onClick(async () => {
              await this.plugin.disconnect();
              this.display();
            })
        );
    }
  }
}
