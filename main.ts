import {
  App,
  ButtonComponent,
  Modal,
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
  ragSyncedMtimes: Record<string, number>;
  lastSyncAt: number | null;
}

const DEFAULT_SETTINGS: VoiceCloudSettings = {
  apiUrl: "",
  apiToken: "",
  autoSyncMinutes: 5,
  ragEnabled: false,
  ragExcludedFolders: "",
  ragSyncedHashes: {},
  ragSyncedMtimes: {},
  lastSyncAt: null,
};

interface PendingNotePayload {
  id: string;
  target_path: string;
  title: string;
  markdown_content: string;
  write_mode?: "create" | "append" | "move";
  target_heading?: string;
  source_path?: string;
  created_at: string;
}

interface RagSyncResponse {
  indexedPaths?: string[];
  deletedPaths?: string[];
  quotaReached?: boolean;
  error?: string;
}

function normalizeApiUrl(raw: string): string {
  let url = raw.trim();
  if (!url) return "";

  if (!/^https?:\/\//i.test(url)) {
    const isLocal = /^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
    url = `${isLocal ? "http" : "https"}://${url}`;
  } else if (/^http:\/\//i.test(url)) {
    const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url);
    if (!isLocal) {
      url = url.replace(/^http:\/\//i, "https://");
    }
  }

  url = url.replace(/\/+$/, "");
  url = url.replace(/\/api$/i, "");
  url = url.replace(/\/+$/, "");

  return url;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseHeadingLine(line: string): { level: number; title: string } | null {
  const match = line.match(/^(#{1,6})\s+(.*)$/);
  if (!match) return null;
  const level = match[1].length;
  const title = match[2].trim().replace(/\s+#+\s*$/, "");
  return { level, title };
}

function insertUnderHeading(
  currentContent: string,
  newBlock: string,
  targetHeading?: string
): string {
  const eol = currentContent.includes("\r\n") ? "\r\n" : "\n";
  const cleanBlock = newBlock.replace(/^(?:\r?\n)+/, "").replace(/(?:\r?\n)+$/, "");
  const hadTrailingNewline = /\r?\n$/.test(currentContent);

  const appendAtEof = (): string => {
    if (!currentContent.trim()) {
      return cleanBlock;
    }
    const trimmedEnd = currentContent.replace(/(?:\r?\n)+$/, "");
    return `${trimmedEnd}${eol}${eol}${cleanBlock}${hadTrailingNewline ? eol : ""}`;
  };

  const trimmedTarget = targetHeading?.trim() ?? "";
  if (!trimmedTarget || !currentContent.trim()) {
    return appendAtEof();
  }

  const parsedTarget = parseHeadingLine(trimmedTarget);
  const lines = currentContent.split(/\r?\n/);

  let fenceChar: string | null = null;
  let fenceLen = 0;
  let headingIndex = -1;
  let headingLevel = 0;

  const updateFenceState = (line: string): boolean => {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (!fenceMatch) return fenceChar !== null;
    const seq = fenceMatch[1];
    if (fenceChar === null) {
      fenceChar = seq[0];
      fenceLen = seq.length;
      return true;
    }
    if (seq[0] === fenceChar && seq.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      fenceChar = null;
      fenceLen = 0;
      return true;
    }
    return true;
  };

  for (let i = 0; i < lines.length; i++) {
    if (updateFenceState(lines[i])) continue;

    const parsed = parseHeadingLine(lines[i]);
    if (!parsed) continue;

    const matches = parsedTarget
      ? parsed.level === parsedTarget.level &&
        parsed.title.toLowerCase() === parsedTarget.title.toLowerCase()
      : parsed.title.toLowerCase() === trimmedTarget.toLowerCase();

    if (matches) {
      headingIndex = i;
      headingLevel = parsed.level;
      break;
    }
  }

  if (headingIndex === -1) {
    return appendAtEof();
  }

  // Walk to the end of this section (line immediately before the next heading of level <= headingLevel, or EOF)
  let sectionEndIndex = lines.length;
  for (let i = headingIndex + 1; i < lines.length; i++) {
    if (updateFenceState(lines[i])) continue;

    const parsed = parseHeadingLine(lines[i]);
    if (parsed && parsed.level <= headingLevel) {
      sectionEndIndex = i;
      break;
    }
  }

  // Find the last non-blank line within the section (never moving above the heading itself)
  let insertAt = sectionEndIndex;
  while (insertAt > headingIndex + 1 && lines[insertAt - 1].trim() === "") {
    insertAt--;
  }

  const beforeLines = lines.slice(0, insertAt);
  const afterLines = lines.slice(sectionEndIndex);
  const blockLines = cleanBlock.split(/\r?\n/);

  const resultLines: string[] = [...beforeLines, "", ...blockLines];
  if (afterLines.length > 0) {
    resultLines.push("", ...afterLines);
  } else if (hadTrailingNewline) {
    resultLines.push("");
  }

  return resultLines.join(eol);
}

export default class VoiceCloudSyncPlugin extends Plugin {
  settings: VoiceCloudSettings = { ...DEFAULT_SETTINGS };
  isSyncing = false;
  private syncIntervalId: number | null = null;
  private syncStateListeners = new Set<() => void>();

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
    this.syncStateListeners.clear();
  }

  onSyncStateChange(listener: () => void): () => void {
    this.syncStateListeners.add(listener);
    return () => {
      this.syncStateListeners.delete(listener);
    };
  }

  private notifySyncStateChange() {
    for (const listener of this.syncStateListeners) {
      listener();
    }
  }

  isConfigured(): boolean {
    return Boolean(normalizeApiUrl(this.settings.apiUrl) && this.settings.apiToken.trim());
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
    const baseUrl = normalizeApiUrl(this.settings.apiUrl);
    if (!baseUrl) {
      new Notice("Enter your server URL before connecting.");
      return false;
    }

    if (this.settings.apiUrl !== baseUrl) {
      this.settings.apiUrl = baseUrl;
      await this.saveSettings();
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
    this.notifySyncStateChange();
    new Notice("Disconnected from Voice Cloud Sync.");
  }

  async syncNow(showNotice: boolean) {
    if (this.isSyncing) {
      if (showNotice) new Notice("Sync already in progress...");
      return;
    }

    if (!this.isConfigured()) {
      if (showNotice) new Notice("Connect Voice Cloud Sync in settings first.");
      return;
    }

    this.isSyncing = true;
    this.notifySyncStateChange();

    const baseUrl = normalizeApiUrl(this.settings.apiUrl);
    const headers = {
      Authorization: `Bearer ${this.settings.apiToken}`,
      "Content-Type": "application/json",
      "X-Plugin-Version": this.manifest.version,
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
      let savedCount = 0;
      let movedCount = 0;

      for (const note of notes) {
        if (note.write_mode === "move") {
          const moveResult = await this.moveNoteSafely(note.source_path, note.target_path);
          if (moveResult === "moved") {
            movedCount++;
            ackIds.push(note.id);
          } else if (moveResult === "skipped_ack") {
            ackIds.push(note.id);
          }
          continue;
        }

        const finalPath =
          note.write_mode === "append"
            ? await this.appendOrCreateNote(
                note.target_path,
                note.markdown_content,
                note.target_heading
              )
            : await this.saveNoteSafely(note.target_path, note.markdown_content);
        if (finalPath) {
          savedCount++;
          ackIds.push(note.id);
        }
      }

      // 2. Acknowledge delivery so server purges note content
      if (ackIds.length > 0) {
        const ackRes = await requestUrl({
          url: `${baseUrl}/api/notes/ack`,
          method: "POST",
          headers,
          body: JSON.stringify({ ids: ackIds }),
          throw: false,
        });
        if (ackRes.status === 200) {
          if (savedCount > 0 && movedCount > 0) {
            new Notice(`Synced ${savedCount} note(s) and moved ${movedCount} note(s).`);
          } else if (movedCount > 0) {
            new Notice(`Moved ${movedCount} note(s) and updated links.`);
          } else if (savedCount > 0) {
            new Notice(`Synced ${savedCount} new note(s).`);
          }
        } else {
          console.error(
            `[Voice Cloud Sync] Failed to acknowledge ${ackIds.length} note(s): HTTP ${ackRes.status}`
          );
          new Notice(
            `Processed ${ackIds.length} note(s) locally, but server acknowledgement failed (HTTP ${ackRes.status}).`
          );
        }
      } else if (showNotice) {
        new Notice("Up to date. No pending notes.");
      }

      // 3. Upload lightweight folder/note path index (no note content)
      await this.uploadVaultIndex(baseUrl, headers);

      // 4. Optional opt-in RAG delta sync (only when explicitly enabled by user)
      if (this.settings.ragEnabled) {
        await this.syncRagDelta(baseUrl, headers, showNotice);
      }

      this.settings.lastSyncAt = Date.now();
      await this.saveSettings();
    } catch {
      if (showNotice) new Notice("Error syncing with Voice Cloud.");
    } finally {
      this.isSyncing = false;
      this.notifySyncStateChange();
    }
  }

  async clearRagMemory() {
    if (!this.isConfigured()) return;
    const baseUrl = normalizeApiUrl(this.settings.apiUrl);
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
    this.settings.ragSyncedMtimes = {};
    await this.saveSettings();
    this.notifySyncStateChange();
    if (res.status === 200) {
      new Notice("Cloud AI memory cleared.");
    } else {
      new Notice("Local sync state reset.");
    }
  }

  private async syncRagDelta(
    baseUrl: string,
    headers: Record<string, string>,
    showProgress: boolean
  ) {
    const excluded = this.settings.ragExcludedFolders
      .split(",")
      .map((f) => normalizePath(f.trim()).toLowerCase())
      .filter(Boolean);

    const isExcluded = (filePath: string): boolean => {
      if (/(\/|^)\./.test(filePath)) return true;
      const lower = filePath.toLowerCase();
      return excluded.some((folder) => lower === folder || lower.startsWith(`${folder}/`));
    };

    const currentFiles = this.app.vault.getMarkdownFiles().filter((f) => !isExcluded(f.path));
    const currentPathSet = new Set(currentFiles.map((f) => f.path));
    const hashes = { ...this.settings.ragSyncedHashes };
    const mtimes = { ...this.settings.ragSyncedMtimes };
    let mtimesUpdated = false;

    const deletes = Object.keys(hashes).filter((p) => !currentPathSet.has(p));
    const toUpsert: Array<{ path: string; hash: string; content: string; mtime: number }> = [];

    for (const file of currentFiles.slice(0, 500)) {
      const mtime = file.stat.mtime;
      if (hashes[file.path] && mtimes[file.path] === mtime) {
        continue;
      }

      const content = await this.app.vault.cachedRead(file);
      if (!content.trim()) continue;
      const hash = await sha256Hex(content);
      if (hashes[file.path] !== hash) {
        toUpsert.push({ path: file.path, hash, content, mtime });
      } else {
        mtimes[file.path] = mtime;
        mtimesUpdated = true;
      }
    }

    if (deletes.length === 0 && toUpsert.length === 0) {
      if (mtimesUpdated) {
        this.settings.ragSyncedMtimes = mtimes;
        await this.saveSettings();
      }
      return;
    }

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
        body: JSON.stringify({
          upserts: batch.map(({ path, hash, content }) => ({ path, hash, content })),
          deletes: pendingDeletes,
        }),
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

      let syncResp: RagSyncResponse | undefined;
      try {
        syncResp = res.json as RagSyncResponse | undefined;
      } catch {
        syncResp = undefined;
      }

      const deletedList = Array.isArray(syncResp?.deletedPaths)
        ? syncResp.deletedPaths
        : pendingDeletes;
      for (const d of deletedList) {
        delete hashes[d];
        delete mtimes[d];
      }

      const batchByPath = new Map(batch.map((item) => [item.path, item]));
      if (Array.isArray(syncResp?.indexedPaths)) {
        for (const indexedPath of syncResp.indexedPaths) {
          const item = batchByPath.get(indexedPath);
          if (item) {
            hashes[item.path] = item.hash;
            mtimes[item.path] = item.mtime;
          }
        }
        processed += syncResp.indexedPaths.length;
      } else {
        for (const item of batch) {
          hashes[item.path] = item.hash;
          mtimes[item.path] = item.mtime;
        }
        processed += batch.length;
      }

      pendingDeletes = [];
      this.settings.ragSyncedHashes = hashes;
      this.settings.ragSyncedMtimes = mtimes;
      await this.saveSettings();
      this.notifySyncStateChange();

      if (syncResp?.quotaReached) {
        progressNotice?.hide();
        new Notice(
          "AI memory plan limit reached. Upgrade your plan or exclude folders to index more notes."
        );
        return;
      }

      if (progressNotice && processed < total) {
        const elapsedSec = (Date.now() - startTime) / 1000;
        const rate = processed / Math.max(elapsedSec, 0.5);
        const remainingSec = Math.max(1, Math.round((total - processed) / rate));
        const eta =
          remainingSec >= 60 ? `~${Math.ceil(remainingSec / 60)}m left` : `~${remainingSec}s left`;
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

  private async moveNoteSafely(
    rawSourcePath: string | undefined,
    rawTargetPath: string
  ): Promise<"moved" | "skipped_ack" | "invalid"> {
    const safeSource = rawSourcePath ? this.validateSafeNotePath(rawSourcePath) : null;
    const safeTarget = this.validateSafeNotePath(rawTargetPath);
    if (!safeSource || !safeTarget) {
      console.warn("[Voice Cloud Sync] Skipping unsafe or incomplete move:", {
        sourcePath: rawSourcePath,
        targetPath: rawTargetPath,
      });
      return "invalid";
    }

    const sourceFile = this.app.vault.getAbstractFileByPath(safeSource);
    if (!(sourceFile instanceof TFile)) {
      console.warn(
        `[Voice Cloud Sync] Skipping move — source file not found (already moved or deleted): ${safeSource}`
      );
      return "skipped_ack";
    }

    if (safeSource === safeTarget) {
      console.warn(`[Voice Cloud Sync] Skipping move — source and target are identical: ${safeSource}`);
      return "skipped_ack";
    }

    const existingDest = this.app.vault.getAbstractFileByPath(safeTarget);
    if (existingDest) {
      console.warn(`[Voice Cloud Sync] Skipping move — destination already exists: ${safeTarget}`);
      new Notice(`Voice Cloud: skipped move — destination already exists (${safeTarget})`);
      return "skipped_ack";
    }

    const parts = safeTarget.split("/");
    const folderPath = parts.slice(0, -1).join("/");
    if (folderPath) {
      await this.ensureFolderExists(folderPath);
    }

    try {
      await this.app.fileManager.renameFile(sourceFile, safeTarget);
      return "moved";
    } catch (err) {
      console.error(
        `[Voice Cloud Sync] Failed to move "${safeSource}" to "${safeTarget}":`,
        err
      );
      return "invalid";
    }
  }

  private async appendOrCreateNote(
    rawPath: string,
    content: string,
    targetHeading?: string
  ): Promise<string | null> {
    const normalized = this.validateSafeNotePath(rawPath);
    if (!normalized) {
      return null;
    }
    let existing = this.app.vault.getAbstractFileByPath(normalized);

    if (!(existing instanceof TFile)) {
      const targetBase = (normalized.split("/").pop() || normalized)
        .replace(/\.md$/i, "")
        .toLowerCase();
      existing =
        this.app.vault
          .getMarkdownFiles()
          .find((f) => f.basename.toLowerCase() === targetBase) || null;
    }

    if (existing instanceof TFile) {
      await this.app.vault.process(existing, (current) =>
        insertUnderHeading(current, content, targetHeading)
      );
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
      if (!file.path || file.path === "/" || /(\/|^)\./.test(file.path)) {
        continue;
      }
      if (file instanceof TFolder) {
        folders.push(file.path);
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
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      apiUrl: normalizeApiUrl(saved?.apiUrl ?? ""),
      ragSyncedHashes: { ...(saved?.ragSyncedHashes ?? {}) },
      ragSyncedMtimes: { ...(saved?.ragSyncedMtimes ?? {}) },
      lastSyncAt: typeof saved?.lastSyncAt === "number" ? saved.lastSyncAt : null,
    };
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class ConfirmModal extends Modal {
  private title: string;
  private message: string;
  private confirmLabel: string;
  private onResult: (confirmed: boolean) => void;
  private resolved = false;

  constructor(
    app: App,
    title: string,
    message: string,
    confirmLabel: string,
    onResult: (confirmed: boolean) => void
  ) {
    super(app);
    this.title = title;
    this.message = message;
    this.confirmLabel = confirmLabel;
    this.onResult = onResult;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: this.title });
    contentEl.createEl("p", { text: this.message });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.resolved = true;
          this.close();
          this.onResult(false);
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.confirmLabel)
          .setWarning()
          .onClick(() => {
            this.resolved = true;
            this.close();
            this.onResult(true);
          })
      );
  }

  onClose() {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.onResult(false);
    }
  }
}

class VoiceCloudSettingTab extends PluginSettingTab {
  plugin: VoiceCloudSyncPlugin;
  private pairingCode = "";
  private statusEl: HTMLElement | null = null;
  private syncButton: ButtonComponent | null = null;
  private unsubscribeSyncState: (() => void) | null = null;

  constructor(app: App, plugin: VoiceCloudSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private formatStatusText(): string {
    if (!this.plugin.isConfigured()) {
      return "Status: not connected — send /conectar to your Telegram bot to generate a pairing code.";
    }
    const lastSyncLabel = this.plugin.settings.lastSyncAt
      ? new Date(this.plugin.settings.lastSyncAt).toLocaleString()
      : "never";
    const ragCount = Object.keys(this.plugin.settings.ragSyncedHashes).length;
    const ragSummary = this.plugin.settings.ragEnabled
      ? `${ragCount} note(s) indexed`
      : ragCount > 0
        ? `off (${ragCount} cached)`
        : "off";
    return `Status: connected · Last sync: ${lastSyncLabel} · AI memory: ${ragSummary}`;
  }

  private updateSyncUi(): void {
    if (this.statusEl) {
      this.statusEl.setText(this.formatStatusText());
    }
    if (this.syncButton) {
      this.syncButton
        .setDisabled(this.plugin.isSyncing)
        .setButtonText(this.plugin.isSyncing ? "Syncing..." : "Sync now");
    }
  }

  hide(): void {
    if (this.unsubscribeSyncState) {
      this.unsubscribeSyncState();
      this.unsubscribeSyncState = null;
    }
    this.statusEl = null;
    this.syncButton = null;
  }

  display(): void {
    this.hide();

    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Connection").setHeading();

    this.statusEl = containerEl.createEl("p", { text: this.formatStatusText() });

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Base URL of your Voice Cloud server (for example, your Cloudflare Worker URL).")
      .addText((text) => {
        text
          .setPlaceholder("https://your-worker.workers.dev")
          .setValue(this.plugin.settings.apiUrl)
          .onChange(async (value) => {
            this.plugin.settings.apiUrl = normalizeApiUrl(value);
            await this.plugin.saveSettings();
          });
        text.inputEl.addEventListener("blur", () => {
          const normalized = normalizeApiUrl(text.getValue());
          if (text.getValue() !== normalized) {
            text.setValue(normalized);
          }
        });
      });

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
        .addButton((btn) => {
          this.syncButton = btn;
          btn
            .setButtonText(this.plugin.isSyncing ? "Syncing..." : "Sync now")
            .setDisabled(this.plugin.isSyncing)
            .onClick(async () => {
              await this.plugin.syncNow(true);
            });
        });

      new Setting(containerEl).setName("AI memory (opt-in)").setHeading();

      new Setting(containerEl)
        .setName("Enable AI memory")
        .setDesc(
          "Opt-in: syncs changed Markdown notes (delta via SHA-256) so you can ask questions about your vault in Telegram."
        )
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.ragEnabled).onChange(async (value) => {
            if (!value) {
              new ConfirmModal(
                this.app,
                "Disable AI memory?",
                "Disabling AI memory will delete all indexed notes from your cloud AI memory. You can re-enable and re-index at any time.",
                "Disable & clear",
                async (confirmed) => {
                  if (!confirmed) {
                    toggle.setValue(true);
                    return;
                  }
                  this.plugin.settings.ragEnabled = false;
                  await this.plugin.saveSettings();
                  await this.plugin.clearRagMemory();
                  this.display();
                }
              ).open();
              return;
            }
            this.plugin.settings.ragEnabled = true;
            await this.plugin.saveSettings();
            this.display();
          })
        );

      if (this.plugin.settings.ragEnabled) {
        new Setting(containerEl)
          .setName("Excluded folders")
          .setDesc(
            "Comma-separated folder paths to never sync to AI memory (for example: Private, Templates)."
          )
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
              .onClick(() => {
                new ConfirmModal(
                  this.app,
                  "Clear cloud AI memory?",
                  "This will delete all indexed note chunks from the server and reset local AI sync state.",
                  "Clear memory",
                  async (confirmed) => {
                    if (!confirmed) return;
                    await this.plugin.clearRagMemory();
                  }
                ).open();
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

    this.unsubscribeSyncState = this.plugin.onSyncStateChange(() => {
      this.updateSyncUi();
    });
  }
}
