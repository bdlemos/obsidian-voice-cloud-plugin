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
}

const DEFAULT_SETTINGS: VoiceCloudSettings = {
  apiUrl: "",
  apiToken: "",
  autoSyncMinutes: 5,
};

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
    } catch {
      if (showNotice) new Notice("Error syncing with Voice Cloud.");
    }
  }

  private async appendOrCreateNote(rawPath: string, content: string): Promise<string | null> {
    const normalized = normalizePath(rawPath);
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

    return this.saveNoteSafely(rawPath, content);
  }

  private async saveNoteSafely(rawPath: string, content: string): Promise<string | null> {
    const normalized = normalizePath(rawPath);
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
