"use strict";

(() => {
  const DATABASE_NAME = "math-notebook-personal-notes-v1";
  const DATABASE_VERSION = 1;
  const STORE_NAME = "notes";
  const COMPARISON_CHUNK_BYTES = 1024 * 1024;

  class ConflictError extends Error {
    constructor(entryId, message = "这道题的复盘笔记已在其他页面更新，请先备份当前内容，再重新载入已保存的笔记。") {
      super(message);
      this.name = "ConflictError";
      this.entryId = entryId;
    }
  }

  function validateId(value, label) {
    if (typeof value !== "string" || !value.trim()) throw new TypeError(`${label}不能为空。`);
    return value;
  }

  function validateContent(record) {
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new TypeError("复盘笔记记录格式错误。");
    validateId(record.entryId, "题目编号");
    if (typeof record.markdown !== "string") throw new TypeError("复盘笔记正文必须是文本。");
    if (!Array.isArray(record.images)) throw new TypeError("复盘笔记缺少图片列表。");
    const ids = new Set();
    const images = record.images.map(image => {
      if (!image || typeof image !== "object") throw new TypeError("复盘笔记图片记录格式错误。");
      validateId(image.id, "图片编号");
      if (ids.has(image.id)) throw new TypeError(`复盘笔记图片编号重复：${image.id}`);
      if (!(image.blob instanceof Blob)) throw new TypeError(`复盘笔记图片内容损坏：${image.id}`);
      ids.add(image.id);
      return { id: image.id, blob: image.blob };
    });
    return { entryId: record.entryId, markdown: record.markdown, images };
  }

  function validateRecord(record) {
    const content = validateContent(record);
    if (!Number.isSafeInteger(record.revision) || record.revision < 1) throw new TypeError("复盘笔记版本号损坏。");
    if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt)) || new Date(record.updatedAt).toISOString() !== record.updatedAt) {
      throw new TypeError("复盘笔记保存时间损坏。");
    }
    return { ...content, revision: record.revision, updatedAt: record.updatedAt };
  }

  function transact(database, mode, operation) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      const store = transaction.objectStore(STORE_NAME);
      let result;
      let failure;
      const guard = callback => event => {
        try {
          callback(event);
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure || transaction.error || new Error("复盘笔记存储事务已中止。"));
      guard(() => operation(store, value => { result = value; }, guard))();
    });
  }

  function readMany(database, entryIds) {
    return transact(database, "readonly", (store, finish, guard) => {
      const records = new Map();
      for (const entryId of entryIds) {
        const request = store.get(entryId);
        request.onsuccess = guard(() => records.set(entryId, request.result === undefined ? null : validateRecord(request.result)));
      }
      finish(records);
    });
  }

  function sameMetadata(first, second) {
    if (first === null || second === null) return first === second;
    if (first.revision !== second.revision || first.updatedAt !== second.updatedAt || first.markdown !== second.markdown || first.images.length !== second.images.length) return false;
    const images = new Map(second.images.map(image => [image.id, image.blob]));
    return first.images.every(image => {
      const other = images.get(image.id);
      return other && image.blob.size === other.size && image.blob.type === other.type;
    });
  }

  async function sameContent(first, second) {
    if (first.markdown !== second.markdown || first.images.length !== second.images.length) return false;
    const images = new Map(second.images.map(image => [image.id, image.blob]));
    for (const image of first.images) {
      const other = images.get(image.id);
      if (!other || image.blob.size !== other.size || image.blob.type !== other.type) return false;
      for (let offset = 0; offset < image.blob.size; offset += COMPARISON_CHUNK_BYTES) {
        const end = offset + COMPARISON_CHUNK_BYTES;
        const [firstBuffer, secondBuffer] = await Promise.all([image.blob.slice(offset, end).arrayBuffer(), other.slice(offset, end).arrayBuffer()]);
        const firstBytes = new Uint8Array(firstBuffer);
        const secondBytes = new Uint8Array(secondBuffer);
        if (!firstBytes.every((value, index) => value === secondBytes[index])) return false;
      }
    }
    return true;
  }

  function createStore(database) {
    return Object.freeze({
      async get(entryId) {
        validateId(entryId, "题目编号");
        return (await readMany(database, [entryId])).get(entryId);
      },

      async save(input, expectedRevision) {
        const content = validateContent(input);
        if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) throw new TypeError("保存时必须提供原笔记版本号，新笔记使用 null。");
        return transact(database, "readwrite", (store, finish, guard) => {
          const request = store.get(content.entryId);
          request.onsuccess = guard(() => {
            const previous = request.result === undefined ? null : validateRecord(request.result);
            if ((previous?.revision ?? null) !== expectedRevision) throw new ConflictError(content.entryId);
            const revision = previous === null ? 1 : previous.revision + 1;
            if (!Number.isSafeInteger(revision)) throw new RangeError("复盘笔记版本号已超出可保存范围。");
            const record = { ...content, revision, updatedAt: new Date().toISOString() };
            store.put(record);
            finish(record);
          });
        });
      },

      list() {
        return transact(database, "readonly", (store, finish, guard) => {
          const request = store.getAll();
          request.onsuccess = guard(() => finish(request.result.map(validateRecord)));
        });
      },

      async import(input) {
        if (!Array.isArray(input)) throw new TypeError("复盘笔记备份必须包含记录列表。");
        const records = input.map(validateRecord);
        const entryIds = records.map(record => record.entryId);
        if (new Set(entryIds).size !== records.length) throw new TypeError("复盘笔记备份含重复题目编号。");
        if (!records.length) return { imported: 0, skipped: 0 };
        const snapshots = await readMany(database, entryIds);
        // Blob 读取会让 IndexedDB 事务失活，先比较字节，再在写事务内核对版本。
        for (const record of records) {
          const previous = snapshots.get(record.entryId);
          if (previous && !await sameContent(previous, record)) {
            throw new ConflictError(record.entryId, "备份中的这道题与当前复盘笔记内容不同，整份备份未导入。请先分别导出保留，再处理冲突。");
          }
        }
        return transact(database, "readwrite", (store, finish, guard) => {
          let imported = 0;
          for (const record of records) {
            const request = store.get(record.entryId);
            request.onsuccess = guard(() => {
              const current = request.result === undefined ? null : validateRecord(request.result);
              if (!sameMetadata(current, snapshots.get(record.entryId))) {
                throw new ConflictError(record.entryId, "导入期间复盘笔记发生了变化，整份备份未导入。请重新导入。");
              }
              if (current === null) {
                store.add(record);
                imported += 1;
              }
              finish({ imported, skipped: records.length - imported });
            });
          }
        });
      },

      close() {
        database.close();
      }
    });
  }

  function open() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) throw new Error("当前浏览器不支持复盘笔记存储，请使用支持 IndexedDB 的浏览器。");
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME, { keyPath: "entryId" });
      request.onerror = () => reject(request.error || new Error("复盘笔记数据库打开失败。"));
      request.onblocked = () => {
        blocked = true;
        reject(new Error("复盘笔记数据库更新被其他页面阻止，请关闭其他错题本页面后重试。"));
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        if (blocked) { database.close(); return; }
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.close();
          reject(new Error("复盘笔记数据库结构损坏，缺少笔记存储。"));
          return;
        }
        resolve(createStore(database));
      };
    });
  }

  window.MathNotebookNotesStore = Object.freeze({ open, ConflictError });
})();
