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

    this.addRibbonIcon("cloud-download", "Sincronizar Voice Cloud", async () => {
      await this.syncNow(true);
    });

    this.addCommand({
      id: "voice-cloud-sync-now",
      name: "Sincronizar notas agora",
      callback: async () => {
        await this.syncNow(true);
      },
    });

    this.addSettingTab(new VoiceCloudSettingTab(this.app, this));

    // Sincronizar automaticamente ao abrir o app (após o vault carregar)
    this.app.workspace.onLayoutReady(() => {
      if (this.isConfigured()) {
        this.syncNow(false);
      }
      this.setupAutoSync();
    });
  }

  onunload() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
    }
  }

  isConfigured(): boolean {
    return Boolean(this.settings.apiUrl.trim() && this.settings.apiToken.trim());
  }

  setupAutoSync() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.settings.autoSyncMinutes > 0 && this.isConfigured()) {
      const ms = this.settings.autoSyncMinutes * 60 * 1000;
      this.syncIntervalId = window.setInterval(() => {
        this.syncNow(false);
      }, ms);
    }
  }

  async pairWithCode(code: string): Promise<boolean> {
    const baseUrl = this.settings.apiUrl.trim().replace(/\/+$/, "");
    if (!baseUrl) {
      new Notice("Preencha a URL do servidor antes de conectar.");
      return false;
    }

    const deviceName = Platform.isIosApp
      ? "iPhone/iPad"
      : Platform.isAndroidApp
        ? "Android"
        : "Notebook/Desktop";

    try {
      const res = await requestUrl({
        url: `${baseUrl}/api/pair`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim(), deviceName }),
        throw: false,
      });

      if (res.status !== 200 || !res.json?.apiToken) {
        new Notice(res.json?.error || "Código inválido ou expirado.");
        return false;
      }

      this.settings.apiToken = res.json.apiToken;
      await this.saveSettings();
      this.setupAutoSync();

      new Notice("✅ Conectado ao Voice Cloud!");
      await this.syncNow(true);
      return true;
    } catch (err) {
      console.error("Voice Cloud pair error:", err);
      new Notice("❌ Erro de conexão ao parear.");
      return false;
    }
  }

  async syncNow(showNotice: boolean) {
    if (!this.isConfigured()) {
      if (showNotice) new Notice("Conecte o Voice Cloud nas configurações primeiro.");
      return;
    }

    const baseUrl = this.settings.apiUrl.trim().replace(/\/+$/, "");
    const headers = {
      Authorization: `Bearer ${this.settings.apiToken}`,
      "Content-Type": "application/json",
    };

    try {
      // 1. Baixar notas pendentes
      const pendingRes = await requestUrl({
        url: `${baseUrl}/api/notes/pending`,
        method: "GET",
        headers,
        throw: false,
      });

      if (pendingRes.status === 401) {
        if (showNotice) new Notice("⚠️ Conexão expirada. Pareie novamente com /conectar.");
        return;
      }

      if (pendingRes.status !== 200) {
        if (showNotice) new Notice("❌ Falha ao buscar notas pendentes.");
        return;
      }

      const notes: PendingNotePayload[] = pendingRes.json?.notes || [];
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

      // 2. Confirmar entrega para limpar do servidor
      if (ackIds.length > 0) {
        await requestUrl({
          url: `${baseUrl}/api/notes/ack`,
          method: "POST",
          headers,
          body: JSON.stringify({ ids: ackIds }),
          throw: false,
        });
        new Notice(`📥 ${ackIds.length} nova(s) nota(s) sincronizada(s)!`);
      } else if (showNotice) {
        new Notice("✅ Tudo atualizado! Nenhuma nota pendente.");
      }

      // 3. Enviar índice leve de pastas e nomes de notas para a IA organizar melhor
      await this.uploadVaultIndex(baseUrl, headers);
    } catch (err) {
      console.error("Voice Cloud sync error:", err);
      if (showNotice) new Notice("❌ Erro ao sincronizar com o Voice Cloud.");
    }
  }

  private async appendOrCreateNote(rawPath: string, content: string): Promise<string | null> {
    const normalized = normalizePath(rawPath);
    let existing = this.app.vault.getAbstractFileByPath(normalized);

    // Se não encontrou pelo caminho exato, tenta localizar pelo nome do arquivo (.md)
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
    if (await this.app.vault.adapter.exists(finalPath)) {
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
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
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

    containerEl.createEl("h2", { text: "Obsidian Voice Cloud" });

    const statusText = this.plugin.isConfigured()
      ? "✅ Conectado ao Telegram"
      : "⚠️ Não conectado — envie /conectar no bot do Telegram";
    containerEl.createEl("p", { text: statusText });

    new Setting(containerEl)
      .setName("URL do Servidor")
      .setDesc("Endereço do Cloudflare Worker (ex: https://obsidian-voice-cloud.seu-subdominio.workers.dev)")
      .addText((text) =>
        text
          .setPlaceholder("https://...")
          .setValue(this.plugin.settings.apiUrl)
          .onChange(async (value) => {
            this.plugin.settings.apiUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Código de Conexão (Telegram)")
      .setDesc("Envie /conectar no bot do Telegram, cole o código aqui e clique em Conectar.")
      .addText((text) =>
        text.setPlaceholder("EX: 8492-XK").onChange((value) => {
          this.pairingCode = value;
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Conectar")
          .setCta()
          .onClick(async () => {
            const ok = await this.plugin.pairWithCode(this.pairingCode);
            if (ok) this.display();
          })
      );

    new Setting(containerEl)
      .setName("Sincronização Automática (minutos)")
      .setDesc("Intervalo para buscar notas novas automaticamente (0 para desativar).")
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
        .setName("Testar Sincronização")
        .setDesc("Busca notas pendentes e envia a lista atualizada de pastas para a IA.")
        .addButton((btn) =>
          btn.setButtonText("Sincronizar agora").onClick(async () => {
            await this.plugin.syncNow(true);
          })
        );
    }
  }
}
