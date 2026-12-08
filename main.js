const { Plugin, PluginSettingTab, Setting, Notice, Modal, ItemView, TFolder, TFile, MarkdownView, MarkdownRenderer, requestUrl } = require('obsidian');

const VIEW_TYPE_GIGACHAT = 'gigachat-sidebar-view';
const DEFAULT_SETTINGS = {
    authKey: '',
    model: 'GigaChat-3-Ultra',
    customSystem: ''
};

const AUTH_URL = "https://ngw.devices." + "sberbank.ru:9443/api/v2/oauth";
const CHAT_URL = "https://api." + "giga.chat/v1/chat/completions";
const FILES_URL = "https://api." + "giga.chat/v1/files";

const SLASH_COMMANDS = [
    { cmd: '/разбор', desc: 'Глубокий разбор и структура заметки', prompt: 'Сделай чёткий структурированный разбор материала, выдели главное и оформи красиво.' },
    { cmd: '/связи', desc: 'Найти связи с другими заметками', prompt: 'Проанализируй содержимое и свяжи эту заметку с подходящими заметками из хранилища через [[ссылки]].' },
    { cmd: '/задачи', desc: 'Вытащить план действий и задачи', prompt: 'Составь конкретный пошаговый план действий в виде чек-листа задач по этой теме.' },
    { cmd: '/порядок', desc: 'Навести порядок в папках и файлах', prompt: 'Проанализируй структуру папок и заметок и разложи файлы логично по папкам.' },
    { cmd: '/шпаргалка', desc: 'Закрепить краткую шпаргалку на экран', prompt: 'Сделай максимально сжатую шпаргалку с ключевыми формулами/фактами и выведи её на экран.' }
];

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function getNodeHttps() {
    try { return typeof require === "function" ? require("https") : null; }
    catch (_) { return null; }
}

function nodeHttpsCall(urlString, options, postData) {
    const https = getNodeHttps();
    return new Promise((resolve, reject) => {
        const u = new URL(urlString);
        const req = https.request({
            hostname: u.hostname,
            port: u.port || 443,
            path: u.pathname + u.search,
            method: options.method || "POST",
            headers: options.headers || {},
            rejectUnauthorized: false,
            timeout: 30000
        }, (res) => {
            let data = "";
            res.on("data", chunk => { data += chunk; });
            res.on("end", () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try { resolve(JSON.parse(data)); }
                    catch (_) { reject(new Error("Некорректный JSON от сервера")); }
                } else {
                    const err = new Error(`HTTP ${res.statusCode}: ${data.slice(0, 120)}`);
                    err.statusCode = res.statusCode;
                    reject(err);
                }
            });
        });
        req.on("timeout", () => { req.destroy(); reject(new Error("Таймаут 30 сек")); });
        req.on("error", err => reject(err));
        if (postData) req.write(postData);
        req.end();
    });
}

async function sberRequest(url, options, body, allowFallback = false) {
    const nodeHttps = getNodeHttps();
    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            let reqBody = body;
            if (attempt === 3 && allowFallback && typeof body === "string" && body.includes("\"model\"")) {
                const parsed = JSON.parse(body);
                parsed.model = "GigaChat-2-Max";
                reqBody = JSON.stringify(parsed);
            }
            if (nodeHttps) {
                return await nodeHttpsCall(url, options, reqBody);
            }
            const res = await requestUrl({
                url,
                method: options.method || "POST",
                headers: options.headers || {},
                body: reqBody,
                throw: false
            });
            if (res.status >= 200 && res.status < 300) {
                return res.json || JSON.parse(res.text);
            }
            const err = new Error(`HTTP ${res.status}: ${(res.text || "").slice(0, 120)}`);
            err.statusCode = res.status;
            throw err;
        } catch (err) {
            lastErr = err;
            const retryable = (err.statusCode >= 500) || /500|502|503|504|Таймаут|timeout|ECONNRESET/i.test(err.message);
            if (!retryable || attempt === 3) throw err;
            await sleep(900 * attempt);
        }
    }
    throw lastErr;
}

async function uploadFileToGigaChat(token, arrayBuffer, fileName) {
    const boundary = "----ObsidianGigaBoundary" + Date.now();
    const ext = fileName.split(".").pop().toLowerCase();
    const mimeMap = {
        png: "image/png", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg",
        pdf: "application/pdf",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        doc: "application/msword"
    };
    const mime = mimeMap[ext] || "application/octet-stream";
    const enc = new TextEncoder();
    const head = enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\ngeneral\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`);
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const fileBytes = new Uint8Array(arrayBuffer);
    const full = new Uint8Array(head.length + fileBytes.length + tail.length);
    full.set(head, 0);
    full.set(fileBytes, head.length);
    full.set(tail, head.length + fileBytes.length);

    const nodeHttps = getNodeHttps();
    if (nodeHttps) {
        return new Promise((resolve, reject) => {
            const u = new URL(FILES_URL);
            const req = nodeHttps.request({
                hostname: u.hostname, port: u.port || 443, path: u.pathname, method: "POST",
                rejectUnauthorized: false, timeout: 35000,
                headers: { "Authorization": `Bearer ${token}`, "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": full.length }
            }, (res) => {
                let data = "";
                res.on("data", c => { data += c; });
                res.on("end", () => {
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        try { resolve(JSON.parse(data).id); } catch (_) { reject(new Error("Ошибка ответа файла")); }
                    } else reject(new Error(`Ошибка файла HTTP ${res.statusCode}`));
                });
            });
            req.on("error", reject);
            req.write(Buffer.from(full));
            req.end();
        });
    }
    const res = await requestUrl({
        url: FILES_URL, method: "POST",
        headers: { "Authorization": `Bearer ${token}`, "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body: full.buffer, throw: false
    });
    if (res.status >= 200 && res.status < 300) return (res.json || JSON.parse(res.text)).id;
    throw new Error(`Ошибка загрузки файла HTTP ${res.status}`);
}

async function inflateRawWeb(uint8) {
    if (typeof DecompressionStream === 'undefined') return '';
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(uint8);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new TextDecoder('utf-8').decode(out);
}

async function extractDocxText(arrayBuffer) {
    try {
        const bytes = new Uint8Array(arrayBuffer);
        const view = new DataView(arrayBuffer);
        let pos = 0;
        while (pos < bytes.length - 30) {
            if (view.getUint32(pos, true) === 0x04034b50) {
                const comp = view.getUint16(pos + 8, true);
                const cSize = view.getUint32(pos + 18, true);
                const fnLen = view.getUint16(pos + 26, true);
                const exLen = view.getUint16(pos + 28, true);
                const name = new TextDecoder('utf-8').decode(bytes.subarray(pos + 30, pos + 30 + fnLen));
                const start = pos + 30 + fnLen + exLen;
                if (name === 'word/document.xml' && cSize > 0 && start + cSize <= bytes.length) {
                    const raw = bytes.subarray(start, start + cSize);
                    const xml = comp === 8 ? await inflateRawWeb(raw) : new TextDecoder('utf-8').decode(raw);
                    return xml.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim();
                }
                pos = start + cSize;
            } else { pos++; }
        }
    } catch (_) {}
    return '';
}

function scoreNameMatch(target, query) {
    if (!target || !query) return 0;
    const t = target.toLowerCase().replace(/ё/g, 'е').trim();
    const q = query.toLowerCase().replace(/ё/g, 'е').trim();
    if (!t || !q) return 0;
    if (t === q) return 100;
    if (t.length < 2 || q.length < 2) return 0;
    if (t.startsWith(q) && q.length >= 3) return 90;
    if (q.startsWith(t) && t.length >= 3) return 88;
    const tStem = t.length > 4 ? t.slice(0, -2) : t;
    const qStem = q.length > 4 ? q.slice(0, -2) : q;
    if (tStem.length >= 3 && qStem.length >= 3 && (tStem === qStem || t.startsWith(qStem) || q.startsWith(tStem))) return 84;
    if (q.length >= 4 && t.includes(q)) return 78;
    return 0;
}

class GigaChatSidebarView extends ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
        this.scopeMode = 'note';
        this.attachedTargets = [];
        this.messages = [];
        this.abortCtrl = null;
        this.suggestTimer = null;
    }
    getViewType() { return VIEW_TYPE_GIGACHAT; }
    getDisplayText() { return 'GigaChat'; }
    getIcon() { return 'mail'; }

    async onOpen() {
        const root = this.containerEl.children[1];
        root.empty();
        const wrap = root.createDiv({ cls: 'giga-sidebar-wrap' });

        const top = wrap.createDiv({ cls: 'giga-top-bar' });
        const brand = top.createDiv({ cls: 'giga-brand' });
        brand.createDiv({ cls: 'giga-pulse-dot' });
        brand.createEl('span', { text: 'GigaChat', cls: 'giga-brand-title' });

        const controls = top.createDiv({ cls: 'giga-brand' });
        const modelSel = controls.createEl('select', { cls: 'giga-model-select' });
        for (const [val, lbl] of [['auto', 'Авто ⚡'], ['GigaChat', 'Lite'], ['GigaChat-2-Pro', '2 Pro'], ['GigaChat-2-Max', '2 Max'], ['GigaChat-3-Ultra', '3 Ultra']]) {
            const opt = modelSel.createEl('option', { value: val, text: lbl });
            if (this.plugin.settings.model === val) opt.selected = true;
        }
        modelSel.addEventListener('change', async () => {
            this.plugin.settings.model = modelSel.value;
            await this.plugin.saveSettings();
        });

        const clearBtn = controls.createEl('button', { text: '🗑', cls: 'giga-icon-btn', attr: { title: 'Очистить диалог' } });
        clearBtn.addEventListener('click', () => {
            this.messages = [];
            this.attachedTargets = [];
            this.renderChips();
            this.renderFeed();
        });

        const tabs = wrap.createDiv({ cls: 'giga-mode-tabs' });
        this.tabNote = tabs.createEl('button', { text: '📄 Текущая заметка', cls: 'giga-mode-tab active' });
        this.tabVault = tabs.createEl('button', { text: '🗂 Весь Vault', cls: 'giga-mode-tab' });
        this.tabNote.addEventListener('click', () => this.setScope('note'));
        this.tabVault.addEventListener('click', () => this.setScope('vault'));

        this.feedEl = wrap.createDiv({ cls: 'giga-chat-feed' });
        this.renderFeed();
        this.buildComposer(wrap);
    }

    setScope(mode) {
        this.scopeMode = mode;
        this.tabNote.toggleClass('active', mode === 'note');
        this.tabVault.toggleClass('active', mode === 'vault');
    }

    renderRichText(container, text) {
        container.empty();
        MarkdownRenderer.render(this.app, text || "", container, "", this.plugin);
        container.querySelectorAll("a.internal-link").forEach(a => {
            a.addEventListener("click", async e => {
                e.preventDefault();
                const href = a.getAttribute("data-href") || a.textContent;
                const f = this.plugin.findBestFile(href, true);
                if (f) await this.app.workspace.getLeaf(false).openFile(f);
            });
        });
    }

    renderFeed() {
        this.feedEl.empty();
        if (this.messages.length === 0) {
            const empty = this.feedEl.createDiv({ cls: 'giga-empty-state' });
            empty.createDiv({ text: 'GigaChat готов к работе', cls: 'giga-empty-title' });
            empty.createDiv({ text: 'Напиши задачу или команду.\nИспользуй @ чтобы прикрепить папку или файл, и / для быстрых шаблонов.', cls: 'giga-empty-hint' });
            return;
        }
        this.messages.forEach((msg, idx) => this.appendMessageDOM(msg, idx));
        this.feedEl.scrollTop = this.feedEl.scrollHeight;
    }

    appendMessageDOM(msg, idx) {
        const empty = this.feedEl.querySelector('.giga-empty-state');
        if (empty) empty.remove();
        const card = this.feedEl.createDiv({ cls: `giga-msg ${msg.role === 'user' ? 'giga-msg-user' : 'giga-msg-ai'}` });
        const textEl = card.createDiv({ cls: 'giga-msg-text' });
        if (msg.role === 'ai') this.renderRichText(textEl, msg.text);
        else textEl.setText(msg.text);

        if (msg.role === 'user') {
            const uBar = card.createDiv({ cls: 'giga-user-actions' });
            const uEdit = uBar.createEl('button', { text: '✏️', cls: 'giga-act-btn', attr: { title: 'Изменить' } });
            uEdit.addEventListener('click', () => { this.inputEl.value = msg.rawText || msg.text; this.inputEl.focus(); });
            const uCopy = uBar.createEl('button', { text: '📋 Копировать', cls: 'giga-act-btn' });
            uCopy.addEventListener('click', () => { navigator.clipboard.writeText(msg.rawText || msg.text); new Notice('Запрос скопирован'); });
        } else if (msg.role === 'ai' && msg.text) {
            const bar = card.createDiv({ cls: 'giga-msg-actions' });
            const copyBtn = bar.createEl('button', { text: '📋 Копировать', cls: 'giga-act-btn' });
            copyBtn.addEventListener('click', () => { navigator.clipboard.writeText(msg.text); new Notice('Скопировано'); });
            const insBtn = bar.createEl('button', { text: '➕ В заметку', cls: 'giga-act-btn' });
            insBtn.addEventListener('click', async () => {
                const af = this.app.workspace.getActiveFile();
                if (!af || af.extension !== 'md') { new Notice('Открой .md заметку'); return; }
                await this.app.vault.append(af, `\n\n${msg.text}\n`);
                new Notice(`Добавлено в «${af.basename}»`);
            });
            const newBtn = bar.createEl('button', { text: '📄 Новая заметка', cls: 'giga-act-btn' });
            newBtn.addEventListener('click', async () => {
                const nf = await this.app.vault.create(`Заметка ${Date.now().toString().slice(-4)}.md`, msg.text);
                await this.app.workspace.getLeaf(true).openFile(nf);
                new Notice(`Создано: ${nf.basename}`);
            });
            if (idx === this.messages.length - 1 && idx > 0) {
                const retryBtn = bar.createEl('button', { text: '🔄 Повторить', cls: 'giga-act-btn' });
                retryBtn.addEventListener('click', () => {
                    const prev = this.messages[idx - 1];
                    if (prev && prev.rawText) {
                        this.messages.splice(idx - 1, 2);
                        this.renderFeed();
                        this.inputEl.value = prev.rawText;
                        this.submitQuery();
                    }
                });
            }
        }
        this.feedEl.scrollTop = this.feedEl.scrollHeight;
    }

    buildComposer(wrap) {
        const compWrap = wrap.createDiv({ cls: 'giga-composer-wrap' });
        this.suggestEl = compWrap.createDiv({ cls: 'giga-suggest-menu' });
        this.suggestEl.style.display = 'none';
        const box = compWrap.createDiv({ cls: 'giga-composer' });
        this.chipsEl = box.createDiv({ cls: 'giga-chips-row' });
        this.renderChips();
        this.inputEl = box.createEl('textarea', { cls: 'giga-textarea', attr: { placeholder: 'Спроси или дай команду (@ папка/файл, / шаблон)...', rows: '2' } });
        const bar = box.createDiv({ cls: 'giga-composer-bar' });
        const left = bar.createDiv({ cls: 'giga-bar-left' });
        const atBtn = left.createEl('button', { text: '@ Контекст', cls: 'giga-icon-btn' });
        const slBtn = left.createEl('button', { text: '/ Команды', cls: 'giga-icon-btn' });
        this.sendBtn = bar.createEl('button', { text: 'Отправить ↵', cls: 'giga-send-btn' });
        atBtn.addEventListener('click', () => { this.inputEl.value += (this.inputEl.value && !this.inputEl.value.endsWith(' ') ? ' ' : '') + '@'; this.inputEl.focus(); this.handleSuggest(); });
        slBtn.addEventListener('click', () => { this.inputEl.value = '/'; this.inputEl.focus(); this.handleSuggest(); });
        this.inputEl.addEventListener('input', () => { this.inputEl.style.height = 'auto'; this.inputEl.style.height = Math.min(this.inputEl.scrollHeight, 150) + 'px'; clearTimeout(this.suggestTimer); this.suggestTimer = setTimeout(() => this.handleSuggest(), 120); });
        this.inputEl.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.submitQuery(); } else if (e.key === 'Escape') { this.suggestEl.style.display = 'none'; } });
        this.sendBtn.addEventListener('click', () => { if (this.abortCtrl) { this.abortCtrl.abort(); return; } this.submitQuery(); });
    }
    renderChips() {
        if (!this.chipsEl) return;
        this.chipsEl.empty();
        for (const item of this.attachedTargets) {
            const chip = this.chipsEl.createDiv({ cls: 'giga-ctx-chip' });
            chip.createEl('span', { text: `${item.type === 'folder' ? '📁' : '📄'} ${item.name}` });
            const close = chip.createEl('span', { text: '×', cls: 'giga-ctx-close' });
            close.addEventListener('click', () => { this.attachedTargets = this.attachedTargets.filter(x => x.path !== item.path); this.renderChips(); });
        }
    }

    handleSuggest() {
        const val = this.inputEl.value;
        const slashMatch = val.match(/^\/([^\s]*)$/);
        if (slashMatch) {
            const q = slashMatch[1].toLowerCase().replace(/ё/g, "е");
            const customPrompts = this.app.vault.getMarkdownFiles()
                .filter(f => f.path.startsWith("Промпты/"))
                .map(f => ({ cmd: "/" + f.basename, desc: "Мой шаблон", file: f }));
            const list = [...SLASH_COMMANDS, ...customPrompts].filter(c => c.cmd.slice(1).toLowerCase().replace(/ё/g, "е").includes(q));
            if (!list.length) { this.suggestEl.style.display = 'none'; return; }
            this.suggestEl.empty();
            this.suggestEl.style.display = 'flex';
            for (const item of list) {
                const row = this.suggestEl.createDiv({ cls: 'giga-suggest-item' });
                row.createEl('span', { text: item.cmd });
                row.createEl('span', { text: item.desc, cls: 'giga-suggest-meta' });
                row.addEventListener('click', async () => { const txt = item.file ? await this.app.vault.cachedRead(item.file) : item.prompt; this.inputEl.value = txt.trim() + ' '; this.suggestEl.style.display = 'none'; this.inputEl.focus(); });
            }
            return;
        }
        const atMatch = val.match(/(?:^|\s)@([^\s@]*)$/);
        if (atMatch) {
            const q = atMatch[1].toLowerCase().replace(/ё/g, 'е');
            const items = this.plugin.getSearchIndex().filter(x => !q || x.low.includes(q)).slice(0, 15);
            if (!items.length) { this.suggestEl.style.display = 'none'; return; }
            this.suggestEl.empty();
            this.suggestEl.style.display = 'flex';
            for (const item of items) {
                const row = this.suggestEl.createDiv({ cls: 'giga-suggest-item' });
                row.createEl('span', { text: `${item.type === 'folder' ? '📁' : '📄'} ${item.name}` });
                row.createEl('span', { text: item.path, cls: 'giga-suggest-meta' });
                row.addEventListener('click', () => {
                    if (!this.attachedTargets.some(x => x.path === item.path)) { this.attachedTargets.push(item); this.renderChips(); }
                    this.inputEl.value = val.replace(/(?:^|\s)@[^\s@]*$/, ' ').trimStart();
                    this.suggestEl.style.display = 'none';
                    this.inputEl.focus();
                });
            }
            return;
        }
        this.suggestEl.style.display = 'none';
    }

    async submitQuery() {
        const text = this.inputEl.value.trim();
        if (!text || this.abortCtrl) return;
        this.suggestEl.style.display = 'none';
        this.inputEl.value = '';
        this.inputEl.style.height = '44px';
        this.abortCtrl = new AbortController();
        this.sendBtn.setText('⏹ Стоп');
        this.sendBtn.addClass('giga-stop-btn');

        const targetsCopy = [...this.attachedTargets];
        const prefix = targetsCopy.length ? `[Контекст: ${targetsCopy.map(t => t.name).join(', ')}]\n` : '';
        const userMsg = { role: 'user', text: prefix + text, rawText: text };
        this.messages.push(userMsg);
        this.appendMessageDOM(userMsg, this.messages.length - 1);

        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const selection = view && view.editor ? view.editor.getSelection() : '';
        const reply = await this.plugin.executeRequest({
            userText: text, scopeMode: this.scopeMode, attachedTargets: targetsCopy,
            savedSelection: selection, history: this.messages.slice(-5, -1), signal: this.abortCtrl.signal
        });

        this.abortCtrl = null;
        this.sendBtn.setText('Отправить ↵');
        this.sendBtn.removeClass('giga-stop-btn');
        const aiMsg = { role: 'ai', text: reply };
        this.messages.push(aiMsg);
        this.appendMessageDOM(aiMsg, this.messages.length - 1);
        this.inputEl.focus();
    }
}

class VoiceCommandModal extends Modal {
    constructor(app, plugin, savedSelection) {
        super(app);
        this.plugin = plugin;
        this.savedSelection = savedSelection;
    }
    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        const box = contentEl.createDiv({ cls: 'giga-composer' });
        const inputEl = box.createEl('input', { type: 'text', placeholder: 'Команда...', cls: 'giga-textarea' });
        const bar = box.createDiv({ cls: 'giga-composer-bar' });
        bar.createEl('span', { text: this.savedSelection ? 'Выделен текст' : this.plugin.settings.model, cls: 'giga-suggest-meta' });
        const sendBtn = bar.createEl('button', { text: 'Выполнить', cls: 'giga-send-btn' });

        const submit = async () => {
            const text = inputEl.value.trim();
            if (!text) return;
            sendBtn.disabled = true;
            sendBtn.textContent = '...';
            const reply = await this.plugin.executeRequest({
                userText: text,
                scopeMode: 'vault',
                attachedTargets: [],
                savedSelection: this.savedSelection
            });
            if (reply && !reply.startsWith('✅')) new Notice(reply.slice(0, 140));
            this.close();
        };
        sendBtn.addEventListener('click', submit);
        inputEl.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
        setTimeout(() => inputEl.focus(), 40);
    }
    onClose() { this.contentEl.empty(); }
}
class GigaChatVoicePlugin extends Plugin {
    async onload() {
        await this.loadSettings();
        this.cachedToken = null;
        this.tokenExpiresAt = 0;
        this.workingScope = this.settings.workingScope || null;
        this.cachedToken = this.settings.cachedToken || null;
        this.tokenExpiresAt = this.settings.tokenExpiresAt || 0;
        this._searchIndex = null;
        const inv = () => { this._searchIndex = null; };
        this.registerEvent(this.app.vault.on("create", inv));
        this.registerEvent(this.app.vault.on("delete", inv));
        this.registerEvent(this.app.vault.on("rename", inv));
        this.cheatsheetEl = null;
        this.cheatsheetAbort = null;

        this.registerView(VIEW_TYPE_GIGACHAT, leaf => new GigaChatSidebarView(leaf, this));

        this.addRibbonIcon('mic', 'GigaChat: Голос', () => this.openVoiceModal());
        this.addRibbonIcon('mail', 'GigaChat: Чат', () => this.activateSidebar());

        this.addCommand({ id: 'start-gigachat-voice', name: 'Голосовая команда', callback: () => this.openVoiceModal() });
        this.addCommand({ id: 'open-gigachat-sidebar', name: 'Открыть панель чата', callback: () => this.activateSidebar() });
        this.addCommand({ id: 'close-gigachat-cheatsheet', name: 'Закрыть шпаргалку', callback: () => this.removeCheatsheet() });
        this.addSettingTab(new GigaChatSettingTab(this.app, this));
    }

    onunload() {
        this.removeCheatsheet();
    }

    async activateSidebar() {
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_GIGACHAT)[0];
        if (!leaf) {
            leaf = workspace.getRightLeaf(false) || workspace.getLeaf(true);
            await leaf.setViewState({ type: VIEW_TYPE_GIGACHAT, active: true });
        }
        workspace.revealLeaf(leaf);
    }

    openVoiceModal() {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const selection = view && view.editor ? view.editor.getSelection() : '';
        new VoiceCommandModal(this.app, this, selection).open();
    }

    async getAccessToken() {
        if (this.cachedToken && Date.now() < this.tokenExpiresAt) return this.cachedToken;
        const key = (this.settings.authKey || '').trim();
        if (!key) throw new Error('Укажи Authorization Key в настройках плагина GigaChat');
        const scopes = this.workingScope ? [this.workingScope] : ['GIGACHAT_API_PERS', 'GIGACHAT_API_B2B', 'GIGACHAT_API_CORP'];
        let lastErr;
        for (const scope of scopes) {
            try {
                const data = await sberRequest(AUTH_URL, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Accept': 'application/json',
                        'RqUID': crypto.randomUUID(),
                        'Authorization': `Basic ${key}`
                    }
                }, `scope=${scope}`, false);
                this.cachedToken = data.access_token;
                this.tokenExpiresAt = Date.now() + 25 * 60 * 1000;
                this.workingScope = scope;
                this.settings.cachedToken = data.access_token;
                this.settings.tokenExpiresAt = this.tokenExpiresAt;
                this.settings.workingScope = scope;
                await this.saveSettings();
                return this.cachedToken;
            } catch (err) { lastErr = err; }
        }
        throw lastErr;
    }

    getSearchIndex() {
        if (this._searchIndex) return this._searchIndex;
        const folders = this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f.path !== "/").map(f => ({ type: "folder", name: f.name, path: f.path, low: f.name.toLowerCase().replace(/ё/g, "е") }));
        const files = this.app.vault.getFiles().filter(f => /^(md|pdf|docx|doc|png|jpg|jpeg|webp)$/i.test(f.extension)).map(f => ({ type: "file", name: f.basename, path: f.path, low: f.basename.toLowerCase().replace(/ё/g, "е") }));
        this._searchIndex = [...folders, ...files];
        return this._searchIndex;
    }
    sanitizePathSegment(name) {
        return (name || '').replace(/\.md$/i, '').replace(/[\\:*?"<>|]/g, '').trim();
    }

    async ensureFolderExists(folderPath) {
        const clean = (folderPath || '').replace(/^\/+|\/+$/g, '').trim();
        if (!clean) return '';
        let current = '';
        for (const part of clean.split('/').map(s => this.sanitizePathSegment(s)).filter(Boolean)) {
            current = current ? `${current}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(current)) {
                try { await this.app.vault.createFolder(current); } catch (_) {}
            }
        }
        return current;
    }

    findBestFile(query, allowDocs = false) {
        if (!query) return null;
        const clean = query.replace(/\.(md|pdf|docx|doc)$/i, '').replace(/^\/+|\/+$/g, '').trim();
        const files = allowDocs
            ? this.app.vault.getFiles().filter(f => /^(md|pdf|docx|doc|png|jpg|jpeg|webp)$/i.test(f.extension))
            : this.app.vault.getMarkdownFiles();
        const exact = files.find(f => f.basename.toLowerCase() === clean.toLowerCase() || f.path.toLowerCase() === query.toLowerCase().trim());
        if (exact) return exact;
        let best = null, bestScore = 0;
        for (const f of files) {
            const score = Math.max(scoreNameMatch(f.basename, clean), scoreNameMatch(f.path.replace(/\.[^.]+$/, ''), clean));
            if (score > bestScore) { bestScore = score; best = f; }
        }
        return bestScore >= 78 ? best : null;
    }

    findBestFolder(query) {
        if (!query) return null;
        const clean = query.replace(/^\/+|\/+$/g, '').trim();
        const folders = this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f.path !== '/');
        const exact = folders.find(f => f.path.toLowerCase() === clean.toLowerCase() || f.name.toLowerCase() === clean.toLowerCase());
        if (exact) return exact;
        let best = null, bestScore = 0;
        for (const f of folders) {
            const score = Math.max(scoreNameMatch(f.name, clean), scoreNameMatch(f.path, clean));
            if (score > bestScore) { bestScore = score; best = f; }
        }
        return bestScore >= 78 ? best : null;
    }
    async readDocumentContent(file, maxLen = 1600) {
        if (!file) return '';
        if (file.extension === 'md') return (await this.app.vault.cachedRead(file)).slice(0, maxLen);
        if (file.extension === 'docx' && (file.stat?.size || 0) < 1500000) {
            const bin = await this.app.vault.readBinary(file);
            return (await extractDocxText(bin)).slice(0, maxLen);
        }
        return '';
    }

    findEmbedInActiveNote(activeFile, regex) {
        if (!activeFile) return null;
        const cache = this.app.metadataCache.getFileCache(activeFile);
        if (!cache || !cache.embeds) return null;
        for (const e of cache.embeds) {
            if (regex.test(e.link)) {
                const target = this.app.metadataCache.getFirstLinkpathDest(e.link, activeFile.path);
                if (target) return target;
            }
        }
        return null;
    }

    async buildVaultContext(userText, scopeMode, attachedTargets, activeFile) {
        const chunks = [];
        const pickedPaths = new Set();

        for (const item of (attachedTargets || [])) {
            if (item.type === "folder") {
                const filesInFolder = this.app.vault.getMarkdownFiles().filter(f => f.path.startsWith(item.path + "/")).slice(0, 8);
                for (const f of filesInFolder) {
                    if (pickedPaths.has(f.path)) continue;
                    pickedPaths.add(f.path);
                    chunks.push(`[Файл: ${f.path}]\n${await this.readDocumentContent(f, 700)}`);
                }
            } else {
                const f = this.app.vault.getAbstractFileByPath(item.path);
                if (f instanceof TFile && !pickedPaths.has(f.path)) {
                    pickedPaths.add(f.path);
                    chunks.push(`[Файл: ${f.path}]\n${await this.readDocumentContent(f, 1600)}`);
                }
            }
        }

        const words = userText.toLowerCase().replace(/ё/g, "е").replace(/[?.,!«»"()]/g, "").split(/\s+/).filter(w => w.length > 3);
        for (const f of this.app.vault.getMarkdownFiles()) {
            if (pickedPaths.has(f.path)) continue;
            if (words.some(w => scoreNameMatch(f.basename, w) >= 84)) {
                pickedPaths.add(f.path);
                const full = await this.app.vault.cachedRead(f);
                const body = full.length > 1600 ? full.slice(0, 600) + "\n...\n" + full.slice(-1000) : full;
                chunks.push(`[Упомянутый файл: ${f.path}]\n${body}`);
            }
        }

        if (activeFile && !pickedPaths.has(activeFile.path)) {
            pickedPaths.add(activeFile.path);
            const full = await this.app.vault.cachedRead(activeFile);
            const limit = scopeMode === "note" ? 1500 : 600;
            const body = full.length > limit ? full.slice(0, Math.floor(limit * 0.4)) + "\n...\n" + full.slice(-Math.ceil(limit * 0.6)) : full;
            chunks.push(`[Активная заметка: ${activeFile.path}]\n${body}`);
        }

        if (scopeMode === "vault") {
            const candidates = this.app.vault.getMarkdownFiles().filter(f => !pickedPaths.has(f.path));
            const scored = [];
            for (const f of candidates) {
                const cache = this.app.metadataCache.getFileCache(f);
                const headings = (cache?.headings || []).map(h => h.heading).join(" ");
                const tags = (cache?.tags || []).map(t => t.tag).join(" ");
                const metaStr = `${f.path} ${headings} ${tags}`.toLowerCase().replace(/ё/g, "е");
                let score = 0;
                for (const w of words) {
                    const st = w.length > 4 ? w.slice(0, -2) : w;
                    if (metaStr.includes(st)) score += 5;
                }
                if (score > 0) scored.push({ f, score });
            }
            scored.sort((a, b) => b.score - a.score);
            for (const item of scored.slice(0, 3)) {
                chunks.push(`[Найдено: ${item.f.path}]\n${await this.readDocumentContent(item.f, 600)}`);
            }
        }
        return chunks.join("\n---\n").slice(0, 2600);
    }

    safeParseJsonArray(rawText) {
        let cleaned = (rawText || "").replace(/```json/gi, "").replace(/```/g, "").trim();
        const sArr = cleaned.indexOf("["), eArr = cleaned.lastIndexOf("]");
        const sObj = cleaned.indexOf("{"), eObj = cleaned.lastIndexOf("}");
        if (sArr !== -1 && eArr !== -1 && (sObj === -1 || sArr < sObj)) cleaned = cleaned.slice(sArr, eArr + 1);
        else if (sObj !== -1 && eObj !== -1) cleaned = `[${cleaned.slice(sObj, eObj + 1)}]`;
        try {
            const parsed = JSON.parse(cleaned);
            return Array.isArray(parsed) ? parsed : [parsed];
        } catch (_) {
            try {
                const repaired = cleaned.replace(/"((?:[^"\\]|\\.)*)"/g, (m, i) => "\"" + i.replace(/\r?\n/g, "\\n").replace(/\t/g, "\\t") + "\"");
                const parsed = JSON.parse(repaired);
                return Array.isArray(parsed) ? parsed : [parsed];
            } catch (__) {
                return [{ action: "answer", content: rawText.trim() }];
            }
        }
    }

    async executeRequest({ userText, scopeMode, attachedTargets, savedSelection, history, signal }) {
        try {
            const clean = userText.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();

            const low = clean.toLowerCase().replace(/ё/g, "е");
            const isChain = /\b(?:и\s+(?:создай|удали|переименуй|перенеси|запиши|напиши|разбери|свяжи|открой)|а потом|затем|после чего)\b/i.test(low);

            if (!isChain) {
                if (/(?:что ты умеешь|помощь|команды|справка|функционал|возможности)/i.test(low) && low.split(/\s+/).length <= 8) {
                    return "⚡ Быстрые команды (0 токенов):\n• Какие папки / что в папке Х / какие заметки\n• Открой [файл/папку/граф]\n• Создай папку [имя] / создай файл [имя] (в папке [папка])\n• Переименуй [старое] в [новое]\n• Перенеси [файл] в папку [папка]\n• Удали [файл/папку]\n\n🧠 Через ИИ (Lite/Pro/Ultra):\n• Цепочки из любых действий за 1 запрос\n• Написание конспектов, разбор фото и PDF/DOCX\n• Связывание заметок [[ссылками]] и шпаргалки";
                }

                if (/(?:какие|покажи|список|выведи|посмотри|есть ли).{0,18}папк/i.test(low) && !/(в папке|из папки|создай|удали|переименуй|перенеси|очист)/i.test(low)) {
                    const dirs = this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f.path !== "/").map(f => f.path).sort();
                    return dirs.length ? "📁 Твои папки:\n" + dirs.map(d => `• ${d}`).join("\n") : "В хранилище пока нет папок.";
                }

                const dirContentMatch = clean.match(/(?:что|какие файлы|какие заметки|покажи|список).{0,18}(?:в папке|внутри|в)\s+[«"]?([^»"?!.]+)[»"]?[?.!]*$/i);
                if (dirContentMatch) {
                    const folder = this.findBestFolder(dirContentMatch[1].trim());
                    if (folder) {
                        const items = this.app.vault.getAllLoadedFiles().filter(f => f.parent && f.parent.path === folder.path);
                        if (!items.length) return `📁 Папка «${folder.path}» пуста.`;
                        return `📁 Содержимое «${folder.path}»:\n` + items.map(f => `${f instanceof TFolder ? "📁" : "📄"} ${f.name}`).join("\n");
                    }
                }

                if (/(?:какие|покажи|список|выведи|последние).{0,18}(?:заметк|файл)/i.test(low) && !/(создай|удали|переименуй|перенеси|в папке)/i.test(low)) {
                    const files = this.app.vault.getMarkdownFiles().slice().sort((a, b) => (b.stat?.mtime || 0) - (a.stat?.mtime || 0)).slice(0, 20);
                    return files.length ? "📄 Заметки:\n" + files.map(f => `• ${f.path}`).join("\n") : "Заметок пока нет.";
                }

                if (/^(?:привет[,!\s]*)?(?:можешь\s+)?(?:открой|покажи)\s+граф[?.!]*$/i.test(clean)) {
                    const r = await this.executeObsidianAction({ action: "open_graph" }, null, null, null, null, savedSelection, clean);
                    return r.log;
                }

                const openMatch = clean.match(/^(?:привет[,!\s]*)?(?:можешь\s+)?(?:открой|зайди в|перейди в)\s+(?:файл|заметку|папку)?\s*[«"]?([^»"?!.]+)[»"]?[?.!]*$/i);
                if (openMatch && !/(разбери|запиши|напиши)/i.test(low)) {
                    const r = await this.executeObsidianAction({ action: "open_note", targetName: openMatch[1].trim() }, null, null, null, null, savedSelection, clean);
                    if (r && r.log && !r.log.startsWith("⚠️")) return r.log;
                }

                const mkFolderMatch = clean.match(/^(?:привет[,!\s]*)?(?:можешь\s+)?(?:создай|сделай|добавь)\s+(?:новую\s+)?папку\s+[«"]?([^»"?!.]+)[»"]?[?.!]*$/i);
                if (mkFolderMatch) {
                    const r = await this.executeObsidianAction({ action: "create_folder", folder: mkFolderMatch[1].trim() }, null, null, null, null, savedSelection, clean);
                    return r.log;
                }

                const mkFileMatch = clean.match(/^(?:привет[,!\s]*)?(?:можешь\s+)?(?:создай|сделай|добавь)\s+(?:новый\s+|новую\s+)?(?:файл|заметку|граф)\s+[«"]?([^»"?!.]+?)[»"]?(?:\s+в\s+(?:папке|папку)\s+[«"]?([^»"?!.]+)[»"]?)?[?.!]*$/i);
                if (mkFileMatch && !/(с текстом|и напиши|и запиши|про |о )/i.test(low)) {
                    const r = await this.executeObsidianAction({ action: "create", targetName: mkFileMatch[1].trim(), folder: (mkFileMatch[2] || "").trim(), content: "" }, null, null, null, null, savedSelection, clean);
                    return r.log;
                }

                const delMatch = clean.match(/^(?:привет[,!\s]*)?(?:можешь\s+)?(?:удали|убери)\s+(?:файл|заметку|папку)?\s*[«"]?([^»"?!.]+)[»"]?[?.!]*$/i);
                if (delMatch) {
                    const r = await this.executeObsidianAction({ action: "delete_item", targetName: delMatch[1].trim() }, null, null, null, null, savedSelection, clean);
                    return r.log;
                }

                const renMatch = clean.match(/^(?:привет[,!\s]*)?(?:можешь\s+)?переименуй\s+(?:файл|заметку|папку)?\s*[«"]?([^»"]+?)\s+(?:в|на)\s+[«"]?([^»"?!.]+)[»"]?[?.!]*$/i);
                if (renMatch) {
                    const r = await this.executeObsidianAction({ action: "rename", targetName: renMatch[1].trim(), newName: renMatch[2].trim() }, null, null, null, null, savedSelection, clean);
                    return r.log;
                }

                const movMatch = clean.match(/^(?:привет[,!\s]*)?(?:можешь\s+)?(?:перенеси|перемести|кинь)\s+(?:файл|заметку)?\s*[«"]?([^»"]+?)\s+в\s+(?:папку\s+)?[«"]?([^»"?!.]+)[»"]?[?.!]*$/i);
                if (movMatch) {
                    const r = await this.executeObsidianAction({ action: "move_note", targetName: movMatch[1].trim(), folder: movMatch[2].trim() }, null, null, null, null, savedSelection, clean);
                    return r.log;
                }
            }

            const token = await this.getAccessToken();
            const folders = this.app.vault.getAllLoadedFiles().filter(f => f instanceof TFolder && f.path !== "/").map(f => f.path).slice(0, 45);
            const allFiles = this.app.vault.getFiles().filter(f => /^(md|pdf|docx|doc|png|jpg|jpeg|webp)$/i.test(f.extension)).map(f => f.basename).slice(0, 60);

            let activeFile = this.app.workspace.getActiveFile();
            const attFiles = (attachedTargets || []).map(t => this.app.vault.getAbstractFileByPath(t.path)).filter(f => f instanceof TFile);
            const attImg = attFiles.find(f => /^(png|jpg|jpeg|webp)$/i.test(f.extension));
            const attDoc = attFiles.find(f => /^(pdf|docx|doc)$/i.test(f.extension));
            const activeImg = attImg || this.findEmbedInActiveNote(activeFile, /\.(png|jpg|jpeg|webp)$/i);
            const activeDoc = attDoc || ((activeFile && /^(pdf|docx|doc)$/i.test(activeFile.extension)) ? activeFile : this.findEmbedInActiveNote(activeFile, /\.(pdf|docx|doc)$/i));
            const contextText = await this.buildVaultContext(clean, scopeMode, attachedTargets, activeFile);

            const chosenModel = (!this.settings.model || this.settings.model === "auto") ? "GigaChat-3-Ultra" : this.settings.model;
            const histMsgs = (history || []).slice(-3).map(m => ({
                role: m.role === "user" ? "user" : "assistant",
                content: (m.rawText || m.text || "").slice(0, 250)
            }));

            const sys = `Ты умный ИИ-ассистент и диспетчер Obsidian. Верни ТОЛЬКО JSON-массив без markdown. Переносы пиши как \\n. Слово "граф" = заметка (узел).
Папки: ${folders.join(", ") || "-"}. Файлы: ${allFiles.join(", ") || "-"}.
Открыт: ${activeFile ? activeFile.basename : "-"}. Фото: ${activeImg ? activeImg.name : "-"}. Документ: ${activeDoc ? activeDoc.name : "-"}. Выделено: ${savedSelection || "-"}.
Контекст:\n${contextText || "-"}\n
Action: open_graph, open_folder(targetName), open_note(targetName), create_folder(folder), create(folder,targetName,content), append(targetName,folder,content), overwrite(targetName,folder,content), move_note(targetName,folder), rename(targetName,newName), delete_item(targetName), clean_folder(targetName,folder), auto_link(targetName,links), task(targetName,content), complete_task(targetName,content), set_yaml(targetName,key,value), replace_selection(content), show_cheatsheet(title,content), solve_image, read_doc(targetName,instruction), answer(content).
Правила:
1) "открой граф" -> open_graph.
2) "зайди/открой папку" -> open_folder.
3) "открой Х" -> open_note.
4) "создай заметку/папку Х" без просьбы написать текст -> create(content:""). Имена файлов и папок пиши СТРОГО как сказал пользователь, БЕЗ .md.
5) "запиши/конспект" -> append/create.
6) "свяжи графы/заметки А и Б" -> auto_link(targetName:"А", links:["Б"]).
7) "кинь/перенеси в папку" -> move_note.
8) "удали" -> delete_item.
9) На любой вопрос или просьбу разобрать/объяснить/решить -> ОБЯЗАТЕЛЬНО верни {"action":"answer","content":"глубокий, понятный и структурированный разбор"}.
10) Цепочки ("открой Х и разбери...", "создай... и запиши...") разбивай по шагам в одном массиве.`;

            const directAttachments = [];
            if (attImg) {
                directAttachments.push(await uploadFileToGigaChat(token, await this.app.vault.readBinary(attImg), attImg.name));
            } else if (attDoc) {
                const docTxt = await this.readDocumentContent(attDoc, 2600);
                if (!docTxt || docTxt.length < 40) {
                    directAttachments.push(await uploadFileToGigaChat(token, await this.app.vault.readBinary(attDoc), attDoc.name));
                }
            }
            const userMsgObj = { role: "user", content: clean };
            if (directAttachments.length) userMsgObj.attachments = directAttachments;
            const payload = JSON.stringify({
                model: directAttachments.length ? "GigaChat-3-Ultra" : chosenModel,
                messages: [{ role: "system", content: sys }, ...histMsgs, userMsgObj],
                temperature: 0.1,
                max_tokens: 950
            });

            const data = await sberRequest(CHAT_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` }
            }, payload, true);

            const rawReply = data.choices[0].message.content;
            const commands = this.safeParseJsonArray(rawReply);

            const replies = [];
            for (const cmd of commands) {
                if (!cmd || !cmd.action) continue;
                if (cmd.action === "answer") {
                    if (cmd.content) replies.push(cmd.content);
                } else {
                    const res = await this.executeObsidianAction(cmd, token, activeFile, activeImg, activeDoc, savedSelection, clean);
                    if (res && res.file) activeFile = res.file;
                    if (res && res.log) replies.push(res.log);
                }
            }
            return replies.join("\n\n") || "✅ Готово";
        } catch (err) {
            console.error(err);
            return `❌ Ошибка: ${err.message}`;
        }
    }

    removeCheatsheet() {
        if (this.cheatsheetAbort) { this.cheatsheetAbort.abort(); this.cheatsheetAbort = null; }
        if (this.cheatsheetEl) { this.cheatsheetEl.remove(); this.cheatsheetEl = null; }
    }

    showCheatsheetWidget(title, bodyText) {
        this.removeCheatsheet();
        this.cheatsheetAbort = new AbortController();
        const sig = this.cheatsheetAbort.signal;
        const card = document.body.createDiv({ cls: 'giga-cheatsheet' });
        const header = card.createDiv({ cls: 'giga-cs-header' });
        header.createEl('span', { text: `📌 ${title || 'Шпаргалка'}`, cls: 'giga-cs-title' });
        const btns = header.createDiv({ cls: 'giga-cs-btns' });
        const minBtn = btns.createEl('button', { text: '—', cls: 'giga-cs-btn' });
        const closeBtn = btns.createEl('button', { text: '✕', cls: 'giga-cs-btn' });
        const body = card.createDiv({ cls: 'giga-cs-body' });
        for (const line of (bodyText || '').split('\n')) {
            if (line.trim()) body.createDiv({ text: line, cls: 'giga-cs-line' });
        }
        let minimized = false;
        minBtn.addEventListener('click', () => {
            minimized = !minimized;
            body.style.display = minimized ? 'none' : 'block';
            minBtn.textContent = minimized ? '+' : '—';
        });
        closeBtn.addEventListener('click', () => this.removeCheatsheet());

        let drag = false, ox = 0, oy = 0;
        header.addEventListener('pointerdown', e => {
            if (e.target.tagName === 'BUTTON') return;
            drag = true;
            const r = card.getBoundingClientRect();
            ox = e.clientX - r.left;
            oy = e.clientY - r.top;
            card.style.right = 'auto';
            card.style.left = `${r.left}px`;
            card.style.top = `${r.top}px`;
        });
        window.addEventListener('pointermove', e => {
            if (!drag) return;
            card.style.left = `${Math.max(8, e.clientX - ox)}px`;
            card.style.top = `${Math.max(8, e.clientY - oy)}px`;
        }, { signal: sig });
        window.addEventListener('pointerup', () => { drag = false; }, { signal: sig });
        this.cheatsheetEl = card;
    }

    async executeObsidianAction(cmd, token, activeFile, activeImg, activeDoc, savedSelection, userText) {
        const targetFile = this.findBestFile(cmd.targetName, false);
        if (cmd.action === 'open_graph') {
            this.app.commands.executeCommandById('graph:open');
            return { file: activeFile, log: '🕸️ Граф открыт' };
        }
        if (cmd.action === 'create_folder') {
            const p = await this.ensureFolderExists(cmd.folder || cmd.targetName);
            return { file: activeFile, log: p ? `📁 Создана папка: ${p}` : '' };
        }
        if (cmd.action === 'delete_item') {
            const f = this.findBestFile(cmd.targetName, true) || this.findBestFolder(cmd.targetName);
            if (!f) return { file: activeFile, log: `⚠️ Не найдено: ${cmd.targetName}` };
            await this.app.vault.trash(f, true);
            return { file: f === activeFile ? null : activeFile, log: `🗑️ Удалено в корзину: ${f.basename || f.name}` };
        }
        if (cmd.action === 'open_note' || cmd.action === 'open_folder') {
            const q = cmd.targetName || cmd.folder;
            const file = this.findBestFile(q, true);
            const folder = !file ? this.findBestFolder(q) : null;
            if (file) {
                const leaf = this.app.workspace.getLeaf(false);
                await leaf.openFile(file);
                return { file, log: `📄 Открыт файл: ${file.name}` };
            }
            if (folder) {
                const leaves = this.app.workspace.getLeavesOfType('file-explorer');
                if (leaves.length > 0 && leaves[0].view.revealInFolder) leaves[0].view.revealInFolder(folder);
                return { file: activeFile, log: `📁 Открыта папка: ${folder.path}` };
            }
            return { file: activeFile, log: `⚠️ Не найдено: ${q}` };
        }
        if (cmd.action === 'rename') {
            const cn = this.sanitizePathSegment(cmd.newName);
            if (!cn) return { file: activeFile };
            const fo = this.findBestFolder(cmd.targetName);
            if (fo) {
                const pp = fo.parent && fo.parent.path !== '/' ? `${fo.parent.path}/` : '';
                await this.app.fileManager.renameFile(fo, `${pp}${cn}`);
                return { file: activeFile, log: `✏️ Папка переименована: ${cn}` };
            }
            const fi = this.findBestFile(cmd.targetName, true) || activeFile;
            if (fi) {
                const pp = fi.parent && fi.parent.path !== '/' ? `${fi.parent.path}/` : '';
                const cleanExtName = cn.replace(new RegExp("\\." + fi.extension + "$", "i"), "");
                await this.app.fileManager.renameFile(fi, `${pp}${cleanExtName}.${fi.extension}`);
                return { file: fi, log: `✏️ Файл переименован: ${cn}` };
            }
        }
        if (cmd.action === 'show_cheatsheet') {
            this.showCheatsheetWidget(cmd.title || cmd.targetName, cmd.content);
            return { file: activeFile, log: '📌 Шпаргалка закреплена' };
        }
        if (cmd.action === 'set_yaml') {
            const n = targetFile || activeFile;
            if (!n || n.extension !== 'md') return { file: activeFile };
            await this.app.fileManager.processFrontMatter(n, fm => { fm[cmd.key] = cmd.value; });
            return { file: n, log: `🏷️ ${n.basename}: ${cmd.key} = ${cmd.value}` };
        }
        if (cmd.action === 'move_note') {
            const fm = this.findBestFile(cmd.targetName, true) || activeFile;
            if (!fm) return { file: activeFile };
            const ef = this.findBestFolder(cmd.folder);
            const df = ef ? ef.path : await this.ensureFolderExists(cmd.folder);
            await this.app.fileManager.renameFile(fm, df ? `${df}/${fm.name}` : fm.name);
            return { file: fm, log: `📦 Перемещено в: ${df || 'Корень'}` };
        }
        if (cmd.action === 'clean_folder') {
            const sf = this.findBestFolder(cmd.targetName);
            if (!sf) return { file: activeFile };
            const ed = this.findBestFolder(cmd.folder);
            const dp = ed ? ed.path : await this.ensureFolderExists(cmd.folder);
            const notes = this.app.vault.getMarkdownFiles().filter(f => f.parent && f.parent.path === sf.path);
            for (const f of notes) await this.app.fileManager.renameFile(f, dp ? `${dp}/${f.name}` : f.name);
            return { file: activeFile, log: `🧹 Перенесено заметок: ${notes.length}` };
        }
        if (cmd.action === 'create' || cmd.action === 'overwrite') {
            const sn = this.sanitizePathSegment(cmd.targetName) || (activeFile ? activeFile.basename : 'Новая заметка');
            const ef = this.findBestFolder(cmd.folder);
            const fp = ef ? ef.path : await this.ensureFolderExists(cmd.folder);
            const full = (cmd.action === 'overwrite' && targetFile) ? targetFile.path : (fp ? `${fp}/${sn}.md` : `${sn}.md`);
            const ex = this.app.vault.getAbstractFileByPath(full);
            const txt = (cmd.content || '').trim();
            if (ex instanceof TFile) {
                if (cmd.action === 'overwrite') await this.app.vault.modify(ex, txt);
                else if (txt) await this.app.vault.append(ex, `\n\n${txt}`);
                await this.app.workspace.getLeaf(false).openFile(ex);
                return { file: ex, log: `✅ Обновлена заметка: ${ex.basename}` };
            }
            const nf = await this.app.vault.create(full, txt);
            await this.app.workspace.getLeaf(false).openFile(nf);
            return { file: nf, log: `✅ Создано: ${sn}` };
        }
        if (cmd.action === 'append' || cmd.action === 'task') {
            const cc = (cmd.content || '').trim();
            if (!cc) return { file: activeFile };
            const add = (cmd.action === 'task' ? '\n- [' + ' ] ' : '\n\n') + cc;
            let n = targetFile || (cmd.targetName ? null : activeFile);
            if (!n) {
                const sn = this.sanitizePathSegment(cmd.targetName) || 'Заметки';
                const ef = this.findBestFolder(cmd.folder);
                const fp = ef ? ef.path : await this.ensureFolderExists(cmd.folder);
                n = await this.app.vault.create(fp ? `${fp}/${sn}.md` : `${sn}.md`, add.trim());
            } else {
                await this.app.vault.append(n, add);
            }
            return { file: n, log: `✅ Записано в «${n.basename}»` };
        }
        if (cmd.action === 'complete_task') {
            const n = targetFile || activeFile;
            if (!n) return { file: activeFile };
            const c = await this.app.vault.read(n);
            const kw = (cmd.content || '').toLowerCase();
            await this.app.vault.modify(n, c.split('\n').map(l => (l.includes('- [' + ' ]') && (!kw || l.toLowerCase().includes(kw))) ? l.replace('- [' + ' ]', '- [x' + ']') : l).join('\n'));
            return { file: n, log: '☑️ Задача выполнена' };
        }
        if (cmd.action === 'auto_link') {
            let n = targetFile || activeFile;
            if (!n) return { file: activeFile };
            const links = [];
            for (const l of (cmd.links || [])) {
                let lf = this.findBestFile(l, false);
                if (!lf && l.trim()) lf = await this.app.vault.create(`${this.sanitizePathSegment(l)}.md`, '');
                if (lf && lf.path !== n.path) links.push(lf.basename);
            }
            if (links.length) await this.app.vault.append(n, `\n\n### Связанные темы\n` + links.map(b => `- [[${b}]]`).join('\n'));
            return { file: n, log: `🕸️ Добавлено связей: ${links.length}` };
        }
        if (cmd.action === 'replace_selection') {
            const v = this.app.workspace.getActiveViewOfType(MarkdownView);
            if (v && v.editor && savedSelection) v.editor.replaceSelection(cmd.content || savedSelection);
            return { file: activeFile, log: '✨ Выделение заменено' };
        }
        if (cmd.action === 'solve_image' && activeImg) {
            const bin = await this.app.vault.readBinary(activeImg);
            const fid = await uploadFileToGigaChat(token, bin, activeImg.name);
            const vd = await sberRequest(CHAT_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` } }, JSON.stringify({
                model: this.settings.model, messages: [{ role: 'user', content: `Разбери кратко: ${userText}`, attachments: [fid] }], temperature: 0.1, max_tokens: 750
            }), true);
            const ans = vd.choices[0].message.content.trim();
            if (activeFile) await this.app.vault.append(activeFile, `\n\n> [!success]- Разбор\n> ${ans.split('\n').join('\n> ')}\n`);
            return { file: activeFile, log: ans };
        }
        if (cmd.action === 'read_doc') {
            const df = this.findBestFile(cmd.targetName, true) || activeDoc;
            if (!df) return { file: activeFile, log: '⚠️ Документ не найден' };
            let txt = await this.readDocumentContent(df, 2800);
            let attachments = [];
            if (!txt || txt.length < 40) attachments = [await uploadFileToGigaChat(token, await this.app.vault.readBinary(df), df.name)];
            const dd = await sberRequest(CHAT_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` } }, JSON.stringify({
                model: this.settings.model, messages: [{ role: 'user', content: `Задача: ${cmd.instruction || userText}\n${txt}` }], temperature: 0.1, max_tokens: 800, ...(attachments.length ? { attachments } : {})
            }), true);
            return { file: activeFile, log: dd.choices[0].message.content.trim() };
        }
        return { file: activeFile };
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }
    async saveSettings() {
        await this.saveData(this.settings);
    }
}

class GigaChatSettingTab extends PluginSettingTab {
    constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
    display() {
        const { containerEl } = this;
        containerEl.empty();
        new Setting(containerEl).setName('Модель GigaChat').addDropdown(d => d
            .addOption('auto', 'Авто (Lite → Pro → Ultra)')
            .addOption('GigaChat-3-Ultra', 'GigaChat 3 Ultra')
            .addOption('GigaChat-2-Max', 'GigaChat 2 Max')
            .addOption('GigaChat-2-Pro', 'GigaChat 2 Pro')
            .addOption('GigaChat', 'GigaChat Lite')
            .setValue(this.plugin.settings.model)
            .onChange(async v => { this.plugin.settings.model = v; await this.plugin.saveSettings(); }));
        new Setting(containerEl).setName('Authorization Key').addText(t => t
            .setPlaceholder('Вставь Base64 ключ Сбера')
            .setValue(this.plugin.settings.authKey)
            .onChange(async v => {
                this.plugin.settings.authKey = v.trim();
                this.plugin.cachedToken = null;
                this.plugin.tokenExpiresAt = 0;
                await this.plugin.saveSettings();
            }));
    }
}
module.exports = GigaChatVoicePlugin;
