# Changelog

All notable changes to **sinway** are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/) and sinway adheres to [Semantic Versioning](https://semver.org/).

## [1.1.1] — Kept State Replaces, Smaller Bundles

### Fixed

- **`persist` merged a stored state deeply**, although `merge` is documented as `{ ...current, ...persisted }`: an optional field that was removed from a stored item or object came back from the initial state after a reload. What `merge` returns is now taken as it is, key by key; keys that it leaves out keep their current value.
- **Every bundle contained `ot-json0`** (about 10 KB minified), also without `temporal({ mode: "ot" })` or the json0 helpers. The package is marked `sideEffects: false`, and the json0 code is a file of its own that a bundler leaves out. Imports stay the same.

## [1.1.0] — Stable Proxies, Write-Time Updates, Typed Middlewares, Agent Docs

### Added

- **Agent docs** (`agents/`, shipped in the package): one `agents/llms.<name>.txt` per source file (purpose, every export, how it works, runnable examples, pitfalls) and a root `agents/llms.txt` with the rules for writing store code. Every `dist/*.d.ts` starts with a pointer to its doc.
- **`check:agents`** script (run in CI and before publishing): fails when a source file has no doc, a doc misses an export of its file, or the root index misses a doc.
- **Typed middleware fields**: `StoreMiddleware<T, Ext>` names the fields a middleware adds; `createStore` returns `StoreTuple<T, Ext>`, so `api.persist` and `api.temporal` are typed (first six middlewares). `StoreTuple` is exported.
- **Key tracking**: `Object.keys`, `for…in`, spreads and `in` on a store re-run when keys are added or removed.

### Fixed

- **Replacing an array gave its items new proxies**, so `<For>` remounted every row (`setState("todos", (l) => [...l, x])`, top-level `produce`, an item moved by `reconcile`). Proxies are now cached per object: the same object always gives the same proxy.
- **Stale reads after a replacement**: a path write to an item after its array was replaced, before anything read the new array, left the item's readers (and later reads) with the old value. Writes now update the signals of the objects they change (the nodes along a path, the objects `reconcile`/`produce`/merges touch, the old and new values of a plain updater), instead of sweeping only the paths read from the root.
- **Class instances, `URL`, typed arrays, `File`, objects with `#private` fields threw when read** through a store, and a frozen object holding objects broke a Proxy invariant. Only arrays and plain objects are proxied now; other values are stored as is; frozen properties are returned as is.
- **`createMutable` arrays**: an index write past the end did not update `length`, and a `length` write left the removed items readable. Both update `length` and the affected indexes. `sort`/`reverse`/`fill`/`copyWithin` return the store instead of the raw array.
- **`setState(produce(...))` at the top level lost deletions.** A produced value is now reconciled into the current objects (deleted keys removed, unchanged objects kept), at the top level and at a path.
- **Undo/redo did not remove keys** added since (top level and nested), and an OT remote op deleting a key was ignored: the tracked slice is now written back with `reconcile`.
- **`undo()`/`redo()` resumed a paused history**: the pause state is restored after applying an entry.
- **A `partialize` returning store objects recorded nothing** (before and after were the same objects): its result is now copied as JSON.
- **OT: undoing an edit before its acknowledgment made the client and the server disagree** (the edit was dropped from the pending list, then applied again when echoed). The edit stays pending; pending ops are also transformed pairwise against a remote op.
- **`persist` always loaded asynchronously** (also from `localStorage`), and a write made before it finished was overwritten by the stored value. Synchronous storages now load inside `createStore`; with an async storage, writes made during the load are applied again on the loaded state, then saved.
- **`persist` warned on every write without storage**, also on the server. It warns once per store, in a browser only.
- **Middleware options did not get the store type** (`partialize: (s) => s.x` saw `object`) and `createJSONStorage(...)` was rejected as `storage` without a type argument. `createStore`'s overloads now type each middleware with the store's type, `createJSONStorage`'s `S` defaults to `never`, and `PersistStorage`'s members are methods, so a storage fits any shape.

### Changed

- A top-level updater that returns the wrong shape (an array for an object store, or a non-array for an array store) throws instead of copying keys across.
- `temporal`'s `partialize` must return an object of state keys (undo throws a clear error otherwise); a result that is not JSON throws before the write.
- Internal: signals hold raw values (the proxy wraps on read); `syncStoreFromRaw(deep, nodes)`, `afterWrite`, `collectTouched` replace the root sweep.

## [1.0.1] — Arrays Keep Their Methods After Writes

### Fixed

- **Store arrays lost their methods and iteration after any write.** Reading an inherited member through a store proxy (`list.find`, `list.map`, `for…of`, spread) gave it a signal, and the next `setState` (any path, or an object merge) treated it as a deleted own key and set it to `undefined`: `.find is not a function`, "Spread syntax requires …iterable". Inherited members are now returned untracked; the elements a method reads are still tracked, so effects that read an array through `.map` or `.reduce` rerun when it changes.

## [1.0.0] — Reactive Stores Extracted from Sinwan

sinway 1.0.0 is the first release of the store package that used to live in `sinwan/store`. Pair with **sinwan 2.0.0** or later. The store reads `signal` and `batch` from `sinwan/reactivity` and does not ship a second reactivity runtime.

### Added

- **`createStore`**: Solid-style `[state, setState]` store with middleware hooks (`applyMiddlewares`, `interceptSetStore`, `afterSetStore`, `interceptGetState`, `afterGetState`).
- **`createMutable` / `modifyMutable`**: mutable store wrapper.
- **`produce` / `reconcile`**: immutable update helpers.
- **`unwrap`**: read a store or mutable value without the proxy.
- **`persist` / `persistStore`**: JSON storage, including a `localStorage` adapter (`createJSONStorage`).
- **`temporal`**: undo and redo. `mode: "ot"` records json0 operations.
- **Patches**: `diff` and `applyPatches`.
- **json0 OT**: `diffJson0`, `applyJson0`, `invertJson0`, `transformJson0`, and `composeJson0` on top of `ot-json0`.

### Changed

- **Peer `sinwan` is `>=2.0.0 <3.0.0`**: Sinwan 2.0.0 removed `sinwan/store`. Apps import stores from `sinway`.
