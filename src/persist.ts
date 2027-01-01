/**
 * Sinway — Persist
 *
 * Zustand-inspired localStorage persistence for `createStore`.
 * @see https://zustand.docs.pmnd.rs/reference/middlewares/persist
 */

import {
  createStore,
  type SetStoreFunction,
  type Store,
  type StoreApi,
  type StoreMiddleware,
} from "./store.ts";
import { $RAW } from "./_internal.ts";
import { reconcile } from "./modifiers.ts";

/** Web Storage–compatible string adapter (localStorage, sessionStorage, memory). */
export interface StateStorage {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => unknown;
  removeItem: (name: string) => unknown;
}

/** Serialized envelope written to storage. */
export type StorageValue<S> = {
  state: S;
  version?: number;
};

/**
 * Typed persist backend (usually from {@link createJSONStorage}). Members are
 * methods so a storage for one shape (`createJSONStorage()` infers `never`
 * when nothing names the shape) fits any `persist` call.
 */
export interface PersistStorage<S> {
  getItem(name: string): StorageValue<S> | null | Promise<StorageValue<S> | null>;
  setItem(name: string, value: StorageValue<S>): unknown;
  removeItem(name: string): unknown;
}

export type JsonStorageOptions = {
  reviver?: (key: string, value: unknown) => unknown;
  replacer?: (key: string, value: unknown) => unknown;
};

/**
 * Build a JSON {@link PersistStorage} from a lazy storage getter.
 * The getter runs once on first use so SSR module eval does not touch
 * `localStorage` before it exists.
 */
export function createJSONStorage<S = never>(
  getStorage: () => StateStorage,
  options?: JsonStorageOptions,
): PersistStorage<S> | undefined {
  let storage: StateStorage | undefined;
  try {
    storage = getStorage();
  } catch {
    return undefined;
  }
  if (storage == null) return undefined;

  return {
    getItem: (name) => {
      const parse = (str: string | null): StorageValue<S> | null => {
        if (str === null) return null;
        return JSON.parse(str, options?.reviver) as StorageValue<S>;
      };
      const str = storage.getItem(name) ?? null;
      if (str instanceof Promise) {
        return str.then(parse);
      }
      return parse(str);
    },
    setItem: (name, value) =>
      storage.setItem(name, JSON.stringify(value, options?.replacer)),
    removeItem: (name) => storage.removeItem(name),
  };
}

export interface PersistOptions<S extends object, PersistedState = S> {
  /** Unique storage key. */
  name: string;
  /**
   * Persist backend. Defaults to `createJSONStorage(() => localStorage)`.
   * Pass `undefined` / omit when storage is unavailable (SSR).
   */
  storage?: PersistStorage<PersistedState> | undefined;
  /** Pick fields to save. Defaults to the full state. */
  partialize?: (state: S) => PersistedState;
  /**
   * Called before rehydration. Return a callback invoked after success or error.
   */
  onRehydrateStorage?: (
    state: S,
  ) => ((state?: S, error?: unknown) => void) | void;
  /** Bump when the persisted shape breaks; pair with {@link migrate}. */
  version?: number;
  /** Transform an older persisted payload when `version` mismatches. */
  migrate?: (
    persistedState: unknown,
    version: number,
  ) => PersistedState | Promise<PersistedState>;
  /**
   * Combine stored state with the current in-memory state.
   * Defaults to a shallow merge: `{ ...current, ...persisted }`.
   */
  merge?: (persistedState: unknown, currentState: S) => S;
  /**
   * When true, skip the initial hydrate so the app can call `rehydrate()` later
   * (useful for SSR).
   */
  skipHydration?: boolean;
}

export interface PersistApi<S extends object> {
  setOptions: <NextPersisted = unknown>(
    options: Partial<PersistOptions<S, NextPersisted>>,
  ) => void;
  clearStorage: () => void;
  rehydrate: () => Promise<void> | void;
  hasHydrated: () => boolean;
  onHydrate: (fn: (state: S) => void) => () => void;
  onFinishHydration: (fn: (state: S) => void) => () => void;
  getOptions: () => PersistOptions<S, unknown>;
}

function readRaw<T extends object>(store: Store<T>): T {
  return (store as object as Record<symbol, T>)[$RAW];
}

function snapshotState<T extends object>(store: Store<T>): T {
  return JSON.parse(JSON.stringify(readRaw(store))) as T;
}

function defaultLocalStorage(): PersistStorage<unknown> | undefined {
  const g = globalThis as { localStorage?: StateStorage };
  if (g.localStorage == null) return undefined;
  return createJSONStorage(() => g.localStorage as StateStorage);
}

function defaultPartialize<T extends object>(state: T): T {
  return state;
}

function defaultMerge<T extends object>(
  persistedState: unknown,
  currentState: T,
): T {
  return {
    ...currentState,
    ...(persistedState as object),
  };
}

/** Store APIs that include the persist control plane. */
export type PersistStoreApi<T extends object> = StoreApi<T> & {
  persist: PersistApi<T>;
};

function isPromiseLike<V>(value: V | PromiseLike<V>): value is PromiseLike<V> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Zustand-style persist middleware for {@link createStore}.
 *
 * Loads the stored state when the store is created: at once from a
 * synchronous storage (`localStorage`), in a later microtask from an async
 * one. Writes made while an async load runs are applied again on top of the
 * loaded state.
 *
 * @example
 * ```ts
 * const [state, setState, api] = createStore(
 *   { count: 0 },
 *   persist({ name: "food-storage" }),
 * );
 * api.persist.clearStorage();
 * ```
 */
export function persist<
  T extends object,
  PersistedState extends object = T,
>(
  baseOptions: PersistOptions<T, PersistedState>,
): StoreMiddleware<T, { persist: PersistApi<T> }> {
  return (api) => {
    let options: PersistOptions<T, PersistedState> = {
      version: 0,
      ...baseOptions,
      storage:
        baseOptions.storage !== undefined
          ? baseOptions.storage
          : (defaultLocalStorage() as
              | PersistStorage<PersistedState>
              | undefined),
      partialize:
        baseOptions.partialize ??
        (defaultPartialize as (state: T) => PersistedState),
      merge: baseOptions.merge ?? defaultMerge,
    };

    let hasHydrated = false;
    let hydrationVersion = 0;
    /** Writes made while an async load runs; replayed on the loaded state (`null`: no load running). */
    let pendingWrites: unknown[][] | null = null;
    let warned = false;
    const hydrationListeners = new Set<(state: T) => void>();
    const finishHydrationListeners = new Set<(state: T) => void>();
    let storage = options.storage;

    const getCurrent = (): T => api.getState();
    /** The setter persist wraps (middlewares applied after persist are outside it). */
    const inner = api.setStore;
    const callInner = (args: readonly unknown[]): void => {
      Reflect.apply(inner, undefined, args);
    };

    const save = (): void => {
      if (!storage) {
        // On the server there is no storage by design: stay quiet.
        if (!warned && typeof window !== "undefined") {
          warned = true;
          console.warn(
            `[sinway persist] Unable to update item '${options.name}', storage is unavailable (warned once).`,
          );
        }
        return;
      }
      const state = options.partialize!(snapshotState(api.store));
      const written = storage.setItem(options.name, {
        state,
        version: options.version,
      });
      if (isPromiseLike(written)) {
        written.then(undefined, (error: unknown) => {
          console.error(`[sinway persist] Could not save '${options.name}':`, error);
        });
      }
    };

    const setWithSave = (...args: unknown[]): void => {
      callInner(args);
      if (pendingWrites) {
        // An async load is running: keep the write to replay it on the loaded state.
        pendingWrites.push(args);
        return;
      }
      save();
    };
    api.setStore = setWithSave as SetStoreFunction<T>;

    const hydrate = (): Promise<void> | void => {
      if (!storage) {
        hasHydrated = true;
        finishHydrationListeners.forEach((cb) => cb(getCurrent()));
        return;
      }

      const currentVersion = ++hydrationVersion;
      const stale = (): boolean => currentVersion !== hydrationVersion;
      hasHydrated = false;
      hydrationListeners.forEach((cb) => cb(getCurrent()));

      const postRehydrationCallback =
        options.onRehydrateStorage?.(getCurrent()) ?? undefined;

      const done = (): void => {
        hasHydrated = true;
        finishHydrationListeners.forEach((cb) => cb(getCurrent()));
      };

      const fail = (error: unknown): void => {
        if (stale()) return;
        const writes = pendingWrites ?? [];
        pendingWrites = null;
        if (writes.length > 0) save();
        postRehydrationCallback?.(undefined, error);
        done();
      };

      const finish = (state: PersistedState | undefined, migrated: boolean): void => {
        if (stale()) return;
        const writes = pendingWrites ?? [];
        pendingWrites = null;
        if (state !== undefined) {
          const current = getCurrent();
          const merged = options.merge!(state, current);
          callInner([
            Array.isArray(current)
              ? merged
              : reconcile({ ...current, ...merged }),
          ]);
          // Writes made during the load win over the stored values.
          for (const args of writes) callInner(args);
        }
        if (migrated || writes.length > 0) save();
        postRehydrationCallback?.(getCurrent(), undefined);
        done();
      };

      const apply = (
        deserialized: StorageValue<PersistedState> | null,
      ): Promise<void> | void => {
        if (stale()) return;
        if (!deserialized) return finish(undefined, false);
        if (
          typeof deserialized.version !== "number" ||
          deserialized.version === options.version
        ) {
          return finish(deserialized.state, false);
        }
        if (!options.migrate) {
          console.error(
            `[sinway persist] State for '${options.name}' could not be migrated (no migrate).`,
          );
          return finish(undefined, false);
        }
        const migrated = options.migrate(deserialized.state, deserialized.version);
        if (isPromiseLike(migrated)) {
          pendingWrites ??= [];
          return Promise.resolve(migrated).then((state) => finish(state, true), fail);
        }
        return finish(migrated, true);
      };

      try {
        const read = storage.getItem(options.name);
        if (isPromiseLike(read)) {
          // Writes queued for a load this one replaces are carried over.
          pendingWrites ??= [];
          return Promise.resolve(read).then(apply).then(undefined, fail);
        }
        return apply(read);
      } catch (error: unknown) {
        fail(error);
      }
    };

    const persistApi: PersistApi<T> = {
      setOptions: (newOptions) => {
        options = { ...options, ...newOptions } as PersistOptions<
          T,
          PersistedState
        >;
        if (newOptions.storage !== undefined) {
          storage = options.storage;
        }
      },
      clearStorage: () => {
        ++hydrationVersion;
        pendingWrites = null;
        storage?.removeItem(options.name);
      },
      getOptions: () => options as PersistOptions<T, unknown>,
      rehydrate: () => hydrate(),
      hasHydrated: () => hasHydrated,
      onHydrate: (cb) => {
        hydrationListeners.add(cb);
        return () => {
          hydrationListeners.delete(cb);
        };
      },
      onFinishHydration: (cb) => {
        finishHydrationListeners.add(cb);
        return () => {
          finishHydrationListeners.delete(cb);
        };
      },
    };

    (api as PersistStoreApi<T>).persist = persistApi;

    if (!options.skipHydration) {
      void hydrate();
    }
  };
}

/**
 * Convenience: `createStore(initial, persist(options))` returning the persist API.
 *
 * @example
 * ```ts
 * const [bears, setBears, persistApi] = persistStore(
 *   { count: 0 },
 *   { name: "food-storage" },
 * );
 * setBears("count", (n) => n + 1);
 * ```
 */
export function persistStore<
  T extends object,
  PersistedState extends object = T,
>(
  initial: T,
  baseOptions: PersistOptions<T, PersistedState>,
): [Store<T>, SetStoreFunction<T>, PersistApi<T>] {
  const [store, setStore, api] = createStore(initial, persist(baseOptions));
  return [store, setStore, api.persist];
}
