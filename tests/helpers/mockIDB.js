export function mockDb() {
  const stores = { identity: new Map(), contacts: new Map(), messages: new Map(), settings: new Map(), audit: new Map() };
  const db = {
    _stores: stores,
    objectStoreNames: Object.keys(stores),
    transaction(names) {
      names = Array.isArray(names) ? names : [names];
      const before = new Map(names.map(name => [name, new Map(stores[name])]));
      let pending = 0, aborted = false;
      const tx = {
        abort() {
          if (aborted) return;
          aborted = true;
          for (const [name, rows] of before) {
            stores[name].clear();
            for (const [key, value] of rows) stores[name].set(key, value);
          }
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore(name) {
          if (!names.includes(name)) throw new Error('store outside transaction');
          const rows = stores[name];
          const request = produce => {
            pending++;
            const req = {};
            queueMicrotask(() => {
              if (aborted) return;
              try { req.result = produce(); req.onsuccess?.(); }
              catch (e) {
                req.error = e;
                let prevented = false;
                req.onerror?.({ target: req, preventDefault() { prevented = true; }, stopPropagation() {} });
                if (!prevented) { tx.error = e; tx.abort(); }
              }
              if (--pending === 0) queueMicrotask(() => { if (!pending && !aborted) tx.oncomplete?.(); });
            });
            return req;
          };
          const put = (value, key, add) => request(() => {
            const id = key ?? (name === 'messages' ? value.msgId : value.id);
            if (id == null) throw new DOMException('missing key', 'DataError');
            if (add && rows.has(id)) throw new DOMException('duplicate', 'ConstraintError');
            if (add && db.failAdd?.(name, value, id)) throw new DOMException('full', 'QuotaExceededError');
            rows.set(id, structuredClone(value));
            return id;
          });
          return {
            get: key => request(() => rows.get(key)),
            put: (value, key) => put(value, key, false),
            add: (value, key) => put(value, key, true),
            count: () => request(() => rows.size),
            getAll: () => request(() => [...rows.values()]),
            getAllKeys: () => request(() => [...rows.keys()]),
          };
        },
      };
      return tx;
    },
  };
  return db;
}
