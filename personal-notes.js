"use strict";

(() => {
  const SAVE_DELAY_MS = 500;
  const PREVIEW_DELAY_MS = 180;
  const BACKUP_FORMAT = "math-notebook-personal-notes";
  const BACKUP_VERSION = 1;
  const IMAGE_PREFIX = "note-image:";

  function addMathRules(markdown) {
    const delimiters = [["$$", "$$"], ["\\[", "\\]"], ["\\(", "\\)"], ["$", "$"]];
    markdown.inline.ruler.before("escape", "personal_math", (state, silent) => {
      const pair = delimiters.find(([left]) => state.src.startsWith(left, state.pos));
      if (!pair) return false;
      const [left, right] = pair;
      const start = state.pos + left.length;
      if (left === "$" && /\s/.test(state.src[start] || " ")) return false;
      let end = state.src.indexOf(right, start);
      while (end >= 0 && state.src[end - 1] === "\\") end = state.src.indexOf(right, end + right.length);
      if (end < 0 || end === start) return false;
      if (left === "$" && (/\s/.test(state.src[end - 1]) || state.src.slice(start, end).includes("\n"))) return false;
      if (!silent) {
        const token = state.push("personal_math", "", 0);
        token.content = state.src.slice(state.pos, end + right.length);
      }
      state.pos = end + right.length;
      return true;
    });
    markdown.block.ruler.before("fence", "personal_math_block", (state, startLine, endLine, silent) => {
      const first = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]).trim();
      const left = first.startsWith("$$") ? "$$" : first.startsWith("\\[") ? "\\[" : null;
      if (!left) return false;
      const right = left === "$$" ? "$$" : "\\]";
      let lastLine = startLine;
      if (!(first.length > left.length && first.endsWith(right))) {
        for (lastLine = startLine + 1; lastLine < endLine; lastLine += 1) {
          const line = state.src.slice(state.bMarks[lastLine], state.eMarks[lastLine]).trim();
          if (line.endsWith(right)) break;
        }
        if (lastLine === endLine) return false;
      }
      if (silent) return true;
      const token = state.push("personal_math_block", "", 0);
      token.content = state.getLines(startLine, lastLine + 1, state.blkIndent, false).trim();
      token.map = [startLine, lastLine + 1];
      state.line = lastLine + 1;
      return true;
    }, { alt: ["paragraph", "blockquote", "list"] });
    markdown.renderer.rules.personal_math = (tokens, index) => `<span class="personal-math">${markdown.utils.escapeHtml(tokens[index].content)}</span>`;
    markdown.renderer.rules.personal_math_block = (tokens, index) => `<div class="personal-math-block">${markdown.utils.escapeHtml(tokens[index].content)}</div>\n`;
  }

  function createMarkdown() {
    if (typeof window.markdownit !== "function") throw new Error("Markdown 组件未载入，请刷新页面或检查 vendor 文件夹。");
    const markdown = window.markdownit({ html: false, breaks: true, linkify: true });
    addMathRules(markdown);
    const renderImage = markdown.renderer.rules.image;
    markdown.renderer.rules.image = (tokens, index, options, environment, renderer) => {
      const token = tokens[index];
      const source = token.attrGet("src");
      if (source.startsWith(IMAGE_PREFIX)) {
        const id = source.slice(IMAGE_PREFIX.length);
        const url = environment.imageUrls.get(id);
        if (!url) {
          environment.errors.push(`图片未找到：${id}。请重新插入图片，或导入包含图片的笔记备份。`);
          return '<span class="personal-note-missing-image">[图片未找到]</span>';
        }
        token.attrSet("src", url);
      }
      token.attrSet("loading", "lazy");
      token.attrSet("title", "点击放大，再次点击恢复");
      return renderImage(tokens, index, options, environment, renderer);
    };
    markdown.renderer.rules.link_open = (tokens, index, options, environment, renderer) => {
      tokens[index].attrSet("target", "_blank");
      tokens[index].attrSet("rel", "noopener noreferrer");
      return renderer.renderToken(tokens, index, options);
    };
    return markdown;
  }

  function dataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.onabort = () => reject(new Error("图片读取已中止。"));
      reader.readAsDataURL(blob);
    });
  }

  async function validateImage(blob) {
    if (!(blob instanceof Blob) || !blob.type.startsWith("image/") || !blob.size) throw new Error("请选择有效的图片文件。");
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight) throw new Error("图片尺寸无效。");
    } catch (error) {
      throw new Error(`图片无法读取：${error.message}`);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function serializeRecords(records) {
    const output = [];
    for (const record of records) {
      const images = [];
      for (const image of record.images) images.push({ id: image.id, dataUrl: await dataUrl(image.blob) });
      output.push({ ...record, images });
    }
    return { format: BACKUP_FORMAT, schemaVersion: BACKUP_VERSION, exportedAt: new Date().toISOString(), records: output };
  }

  function checkImageReferences(markdown, record) {
    const ids = new Set(record.images.map(image => image.id));
    function check(tokens) {
      for (const token of tokens) {
        if (token.type === "image") {
          const source = token.attrGet("src");
          if (source.startsWith(IMAGE_PREFIX) && !ids.has(source.slice(IMAGE_PREFIX.length))) {
            throw new Error(`备份缺少笔记中引用的图片：${source.slice(IMAGE_PREFIX.length)}。整份备份未导入。`);
          }
        }
        if (token.children) check(token.children);
      }
    }
    check(markdown.parse(record.markdown, {}));
  }

  async function parseBackup(file, entryIds, markdown) {
    const backup = JSON.parse(await file.text());
    if (backup?.format !== BACKUP_FORMAT || backup.schemaVersion !== BACKUP_VERSION || !Array.isArray(backup.records)) throw new Error("这不是支持的复盘笔记备份文件。");
    const records = [];
    for (const record of backup.records) {
      if (!record || !entryIds.has(record.entryId)) throw new Error(`备份包含当前错题本中不存在的题目：${record?.entryId}`);
      if (!Array.isArray(record.images)) throw new Error("备份的图片列表损坏。");
      const images = [];
      for (const image of record.images) {
        if (typeof image?.dataUrl !== "string") throw new Error("备份的图片内容损坏。");
        const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(image.dataUrl);
        if (!match) throw new Error("备份的图片编码无效。");
        const bytes = Uint8Array.from(atob(match[2]), character => character.charCodeAt(0));
        const blob = new Blob([bytes], { type: match[1] });
        await validateImage(blob);
        images.push({ id: image.id, blob });
      }
      const restored = { ...record, images };
      checkImageReferences(markdown, restored);
      records.push(restored);
    }
    return records;
  }

  function downloadBackup(backup, label) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `数学复盘笔记_${label}_${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function create({ entries }) {
    const markdown = createMarkdown();
    const entryIds = new Set(entries.map(entry => entry.id));
    const ids = ["editor", "editor-panel", "preview", "edit-tab", "preview-tab", "status", "error", "render-error", "add-image", "image-file", "save", "export-current", "reload"];
    const dom = Object.fromEntries(ids.map(id => [id, document.getElementById(`personal-note-${id}`)]));
    const root = document.getElementById("personal-notes");
    const backupStatus = document.getElementById("personal-notes-backup-status");
    let current = null;
    let storePromise = null;
    let saveTimer;
    let previewTimer;
    let mode = "preview";

    async function getStore() {
      if (!storePromise) storePromise = window.MathNotebookNotesStore.open();
      try { return await storePromise; }
      catch (error) { storePromise = null; throw error; }
    }

    function status(message, state = "ready") {
      dom.status.textContent = message;
      dom.status.dataset.state = state;
    }

    function clearError() {
      dom.error.hidden = true;
      dom.error.textContent = "";
      dom.reload.hidden = true;
    }

    function showError(error, session = current) {
      console.error(error);
      if (session !== current) return;
      if (session) session.failed = true;
      status(session?.dirty ? "尚未保存" : "读取失败", "error");
      dom.error.textContent = `${error.message}${session?.dirty ? " 当前输入仍保留，请重试保存或导出本题备份。" : ""}`;
      dom.error.hidden = false;
      dom.reload.hidden = false;
    }

    function setMode(next) {
      mode = next;
      const editing = mode === "edit";
      dom["editor-panel"].hidden = !editing;
      dom.preview.hidden = editing;
      dom["edit-tab"].setAttribute("aria-selected", String(editing));
      dom["preview-tab"].setAttribute("aria-selected", String(!editing));
      if (editing) dom.editor.focus({ preventScroll: true });
      else renderPreview();
    }

    function renderPreview() {
      clearTimeout(previewTimer);
      if (!current?.loaded) return;
      const errors = [];
      try {
        if (!current.markdown.trim()) dom.preview.innerHTML = '<p class="personal-note-empty">还没有复盘笔记。点击“写笔记”，记下这道题的思路与错因。</p>';
        else {
          dom.preview.innerHTML = markdown.render(current.markdown, { imageUrls: current.imageUrls, errors });
          for (const formula of dom.preview.querySelectorAll(".personal-math, .personal-math-block")) {
            window.MathNotebookMath.render(formula, message => errors.push(message));
          }
        }
      } catch (error) {
        dom.preview.replaceChildren();
        errors.push(`预览失败：${error.message}`);
        console.error(error);
      }
      dom["render-error"].hidden = errors.length === 0;
      dom["render-error"].textContent = [...new Set(errors)].join(" " );
    }

    function savedStatus(session) {
      if (session !== current) return;
      const time = session.updatedAt ? new Date(session.updatedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "";
      status(time ? `已保存 · ${time}` : "保存在当前浏览器");
    }

    async function saveSession(session) {
      if (!session?.loaded || !session.dirty) return;
      if (session.saving) return session.saving;
      session.saving = (async () => {
        const store = await getStore();
        while (session.dirty) {
          const serial = session.serial;
          const snapshot = { entryId: session.entryId, markdown: session.markdown, images: [...session.images] };
          if (session === current) status("正在保存…");
          const saved = await store.save(snapshot, session.revision);
          session.revision = saved.revision;
          session.updatedAt = saved.updatedAt;
          session.dirty = serial !== session.serial;
        }
        session.failed = false;
        if (session === current) clearError();
        savedStatus(session);
      })();
      try { await session.saving; }
      finally { session.saving = null; }
    }

    function changed() {
      current.markdown = dom.editor.value;
      current.serial += 1;
      current.dirty = true;
      status("尚未保存", current.failed ? "error" : "pending");
      clearTimeout(saveTimer);
      clearTimeout(previewTimer);
      const session = current;
      if (!session.failed) saveTimer = setTimeout(() => saveSession(session).catch(error => showError(error, session)), SAVE_DELAY_MS);
      previewTimer = setTimeout(renderPreview, PREVIEW_DELAY_MS);
    }

    async function flush() {
      clearTimeout(saveTimer);
      const session = current;
      if (!session) return true;
      try {
        if (session.inserting) await session.inserting;
        if (session.saving) await session.saving;
        await saveSession(session);
        return true;
      } catch (error) {
        showError(error, session);
        return false;
      }
    }

    function disposeSession() {
      clearTimeout(previewTimer);
      if (current) for (const url of current.imageUrls.values()) URL.revokeObjectURL(url);
    }

    async function open(entryId) {
      disposeSession();
      current = { entryId, markdown: "", images: [], imageUrls: new Map(), revision: null, updatedAt: null, loaded: false, dirty: false, serial: 0, saving: null, inserting: null, failed: false };
      const session = current;
      clearError();
      dom["render-error"].hidden = true;
      dom.editor.value = "";
      dom.editor.disabled = true;
      dom["add-image"].disabled = true;
      dom.save.disabled = true;
      dom["export-current"].disabled = true;
      dom.preview.textContent = "正在读取复盘笔记…";
      status("正在读取…");
      setMode("preview");
      try {
        const record = await (await getStore()).get(entryId);
        if (session !== current) return;
        if (record) Object.assign(session, record);
        for (const image of session.images) session.imageUrls.set(image.id, URL.createObjectURL(image.blob));
        session.loaded = true;
        dom.editor.value = session.markdown;
        dom.editor.disabled = false;
        dom["add-image"].disabled = false;
        dom.save.disabled = false;
        dom["export-current"].disabled = false;
        savedStatus(session);
        renderPreview();
      } catch (error) {
        if (session !== current) { console.error(error); return; }
        dom.preview.textContent = "复盘笔记暂时无法读取。";
        showError(error, session);
      }
    }

    function insertImages(files) {
      if (!current?.loaded || current.inserting || !files.length) return;
      const session = current;
      const start = dom.editor.selectionStart;
      const end = dom.editor.selectionEnd;
      dom.editor.readOnly = true;
      dom["add-image"].disabled = true;
      status("正在读取图片…");
      session.inserting = (async () => {
        const images = [];
        for (const file of files) {
          await validateImage(file);
          images.push({ id: crypto.randomUUID(), blob: file });
        }
        for (const image of images) {
          session.images.push(image);
          session.imageUrls.set(image.id, URL.createObjectURL(image.blob));
        }
        const text = images.map(image => `![复盘图片](${IMAGE_PREFIX}${image.id})`).join("\n\n");
        dom.editor.setRangeText(`\n${text}\n`, start, end, "end");
        changed();
        setMode("edit");
      })();
      session.inserting.catch(error => showError(error, session)).finally(() => {
        session.inserting = null;
        dom.editor.readOnly = false;
        dom["add-image"].disabled = false;
      });
    }

    async function exportCurrent() {
      if (!current?.loaded) throw new Error("当前笔记尚未读取，无法导出。");
      if (current.inserting) await current.inserting;
      const snapshot = { entryId: current.entryId, markdown: current.markdown, images: [...current.images], revision: current.revision ?? 1, updatedAt: current.dirty || !current.updatedAt ? new Date().toISOString() : current.updatedAt };
      downloadBackup(await serializeRecords([snapshot]), "本题");
    }

    async function runBackup(button, operation) {
      button.disabled = true;
      backupStatus.textContent = "正在处理笔记备份…";
      try { backupStatus.textContent = await operation(); }
      catch (error) { backupStatus.textContent = `备份操作失败：${error.message}`; console.error(error); }
      finally { button.disabled = false; }
    }

    dom.editor.addEventListener("input", changed);
    dom["edit-tab"].addEventListener("click", () => setMode("edit"));
    dom["preview-tab"].addEventListener("click", () => setMode("preview"));
    dom.save.addEventListener("click", flush);
    dom.editor.addEventListener("keydown", event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void flush(); }
    });
    dom.editor.addEventListener("paste", event => {
      const images = Array.from(event.clipboardData?.items || []).filter(item => item.kind === "file" && item.type.startsWith("image/")).map(item => item.getAsFile());
      if (!images.length) return;
      event.preventDefault();
      insertImages(images);
    });
    dom["add-image"].addEventListener("click", () => dom["image-file"].click());
    dom["image-file"].addEventListener("change", () => {
      insertImages(Array.from(dom["image-file"].files));
      dom["image-file"].value = "";
    });
    dom["export-current"].addEventListener("click", () => exportCurrent().catch(error => showError(error)));
    dom.reload.addEventListener("click", async () => {
      if (current.inserting || current.saving) return;
      if (current.dirty && !window.confirm("重新读取会放弃当前尚未保存的输入。请先“导出本题”保留内容。确定重新读取吗？")) return;
      clearTimeout(saveTimer);
      await open(current.entryId);
    });
    dom.preview.addEventListener("click", event => {
      if (event.target instanceof HTMLImageElement) event.target.classList.toggle("personal-image-expanded");
    });
    dom.preview.addEventListener("error", event => {
      if (!(event.target instanceof HTMLImageElement)) return;
      dom["render-error"].hidden = false;
      dom["render-error"].textContent = "有图片无法显示，请检查图片地址或重新插入图片。";
    }, true);
    const exportButton = document.getElementById("personal-notes-export");
    const importButton = document.getElementById("personal-notes-import");
    const importFile = document.getElementById("personal-notes-import-file");
    exportButton.addEventListener("click", () => runBackup(exportButton, async () => {
      if (!await flush()) throw new Error("当前笔记未能保存，请先在题目中导出本题备份。");
      const records = await (await getStore()).list();
      downloadBackup(await serializeRecords(records), "全部");
      return `已导出 ${records.length} 道题的复盘笔记及图片。`;
    }));
    importButton.addEventListener("click", () => importFile.click());
    importFile.addEventListener("change", () => {
      const file = importFile.files[0];
      importFile.value = "";
      if (!file) return;
      void runBackup(importButton, async () => {
        if (!await flush()) throw new Error("当前笔记未能保存，请先在题目中导出本题备份。");
        const records = await parseBackup(file, entryIds, markdown);
        const result = await (await getStore()).import(records);
        return `已导入 ${result.imported} 道题，相同笔记跳过 ${result.skipped} 道。重新打开题目即可查看。`;
      });
    });
    window.addEventListener("beforeunload", event => {
      if (!current?.dirty && !current?.inserting) return;
      void flush();
      event.preventDefault();
      event.returnValue = "";
    });
    document.addEventListener("visibilitychange", () => { if (document.hidden) void flush(); });

    return Object.freeze({ open, flush, focus() { root.scrollIntoView({ block: "start", behavior: "smooth" }); setMode("edit"); } });
  }

  window.MathNotebookPersonalNotes = Object.freeze({ create });
})();
