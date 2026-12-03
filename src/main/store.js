'use strict';
/** Persistência simples em JSON (configurações e biblioteca), com escrita atômica. */
const fs = require('node:fs');
const path = require('node:path');

class JsonFile {
  constructor(file, defaults) {
    this.file = file;
    this.defaults = defaults;
    this.data = this.#read();
  }

  #read() {
    try {
      return { ...structuredClone(this.defaults), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } catch {
      return structuredClone(this.defaults);
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

class Library {
  constructor(dir) {
    this.store = new JsonFile(path.join(dir, 'library.json'), { items: [] });
  }

  list() {
    return this.store.data.items.slice().sort((a, b) => b.addedAt - a.addedAt);
  }

  get(id) {
    return this.store.data.items.find((i) => i.id === id) || null;
  }

  add(item) {
    this.store.data.items.push(item);
    this.store.save();
    return item;
  }

  remove(id) {
    const items = this.store.data.items;
    const idx = items.findIndex((i) => i.id === id);
    if (idx < 0) return null;
    const [item] = items.splice(idx, 1);
    this.store.save();
    return item;
  }
}

module.exports = { JsonFile, Library };
