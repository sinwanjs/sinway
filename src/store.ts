/**
 * Sinway — createStore
 *
 * Creates a read-only reactive store proxy and a setter function
 * that supports top-level updates and path syntax.
 * Optional {@link StoreMiddleware}s wrap `setStore` (Zustand-style).
 */

import { batch } from "sinwan/reactivity";
import {
  $RAW,
  afterWrite,
  collectTouched,
  isWrappable,
  reconcileIntoRaw,
  syncStoreFromRaw,
  unwrapValue,
  wrap,
} from "./_internal.ts";
import {
  applyMiddlewares,
  type StoreApi,
  type StoreMiddleware,
} from "./middleware.ts";
import { isProduceModifier, isStoreModifier } from "./modifiers.ts";

export type { StoreApi, StoreMiddleware } from "./middleware.ts";
export {
  applyMiddlewares,
  interceptSetStore,
  afterSetStore,
  interceptGetState,
  afterGetState,
} from "./middleware.ts";

// ─── Types ─────────────────────────────────────────────────

type Primitive = string | number | boolean | bigint | symbol | undefined | null;

/** Deep readonly utility that makes the store read-only at the type level. */
export type DeepReadonly<T> = T extends Primitive
  ? T
  : T extends Array<infer U>
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends Map<infer K, infer V>
      ? ReadonlyMap<K, DeepReadonly<V>>
      : T extends Set<infer U>
        ? ReadonlySet<DeepReadonly<U>>
        : T extends Function
          ? T
          : { readonly [K in keyof T]: DeepReadonly<T[K]> };

/** The reactive store type — read-only at the type level. */
export type Store<T> = DeepReadonly<T>;

/** Helper: value or updater function for a given property type. */
type ValueOrUpdater<V> = V | ((prev: V) => V);

/**
 * Strongly-typed setter for a reactive store.
 * Supports top-level updates and path-based updates up to 4 levels deep.
 */
export interface SetStoreFunction<T> {
  // Top-level: partial object merge or function updater
  (setter: Partial<T> | ((prev: T) => T | Partial<T>)): void;

  // 1-level path
  <K1 extends keyof T>(key1: K1, value: ValueOrUpdater<T[K1]>): void;

  // 2-level path
  <K1 extends keyof T, K2 extends keyof T[K1]>(
    key1: K1,
    key2: K2,
    value: ValueOrUpdater<T[K1][K2]>,
  ): void;

  // 3-level path
  <K1 extends keyof T, K2 extends keyof T[K1], K3 extends keyof T[K1][K2]>(
    key1: K1,
    key2: K2,
    key3: K3,
    value: ValueOrUpdater<T[K1][K2][K3]>,
  ): void;

  // 4-level path
  <
    K1 extends keyof T,
    K2 extends keyof T[K1],
    K3 extends keyof T[K1][K2],
    K4 extends keyof T[K1][K2][K3],
  >(
    key1: K1,
    key2: K2,
    key3: K3,
    key4: K4,
    value: ValueOrUpdater<T[K1][K2][K3][K4]>,
  ): void;

  // Fallback for deeper paths or dynamic keys
  (...path: [...PropertyKey[], unknown]): void;
}

export type CreateStoreOptions = {
  name?: string;
};

/** Keep middleware arguments from widening `T` inferred from the initial state. */
type NoInferStore<T> = [T][T extends unknown ? 0 : never];

/** A middleware position of `createStore`: it adds the fields `E` to the handle. */
type Mw<T extends object, E extends object> = StoreMiddleware<NoInferStore<T>, E>;

/** `createStore`'s tuple: the handle carries the fields the middlewares add. */
export type StoreTuple<T extends object, Ext extends object = {}> = [
  Store<T>,
  SetStoreFunction<T>,
  StoreApi<T> & Ext,
];

// ─── Implementation ──────────────────────────────────────

/**
 * Create a reactive store and its setter.
 *
 * The store proxy is read-only — writes must go through `setStore`.
 * Property reads track at the property level (fine-grained).
 *
 * Pass {@link StoreMiddleware} functions after the initial state (and optional
 * `{ name }`) to compose behavior — same idea as Zustand middlewares. The
 * fields they add (`api.persist`, `api.temporal`) are typed on the third
 * element (for the first six middlewares).
 *
 * @example
 * ```ts
 * const [state, setState, api] = createStore(
 *   { count: 0 },
 *   persist({ name: "counter" }),
 *   temporal(),
 * );
 * api.temporal.undo();
 * ```
 */
export function createStore<
  T extends object = {},
  E1 extends object = {},
  E2 extends object = {},
  E3 extends object = {},
  E4 extends object = {},
  E5 extends object = {},
  E6 extends object = {},
>(
  store?: T | Store<T>,
  m1?: Mw<T, E1>,
  m2?: Mw<T, E2>,
  m3?: Mw<T, E3>,
  m4?: Mw<T, E4>,
  m5?: Mw<T, E5>,
  m6?: Mw<T, E6>,
  ...more: Mw<T, object>[]
): StoreTuple<T, E1 & E2 & E3 & E4 & E5 & E6>;
export function createStore<
  T extends object = {},
  E1 extends object = {},
  E2 extends object = {},
  E3 extends object = {},
  E4 extends object = {},
  E5 extends object = {},
  E6 extends object = {},
>(
  store: T | Store<T> | undefined,
  options: CreateStoreOptions,
  m1?: Mw<T, E1>,
  m2?: Mw<T, E2>,
  m3?: Mw<T, E3>,
  m4?: Mw<T, E4>,
  m5?: Mw<T, E5>,
  m6?: Mw<T, E6>,
  ...more: Mw<T, object>[]
): StoreTuple<T, E1 & E2 & E3 & E4 & E5 & E6>;
export function createStore<T extends object = {}>(
  store?: T | Store<T>,
  ...args: (CreateStoreOptions | StoreMiddleware<T, object> | undefined)[]
): StoreTuple<T> {
  let name: string | undefined;
  const middlewares: StoreMiddleware<T, object>[] = [];
  for (const [index, arg] of args.entries()) {
    if (isStoreMiddleware(arg)) middlewares.push(arg);
    else if (index === 0 && arg) name = arg.name;
  }

  const raw: T = store != null ? readInitialRaw(store) : ({} as T);
  const proxy = wrap(raw, false) as Store<T>;

  function setStore(...setArgs: unknown[]): void {
    if (setArgs.length === 1) {
      const arg = setArgs[0];
      if (typeof arg === "function") {
        setWithFunction(raw, arg as (prev: T) => unknown);
      } else if (arg !== null && typeof arg === "object") {
        // Deep merge, arrays matched by `id`.
        batch(() => {
          const [, nodes] = collectTouched(() => reconcileIntoRaw(raw, arg, "id", true));
          syncStoreFromRaw([], nodes);
        });
      } else {
        throw new Error(
          "setStore argument must be an object or a function modifier.",
        );
      }
    } else {
      const path = setArgs.slice(0, -1) as PropertyKey[];
      const value = setArgs[setArgs.length - 1];
      batch(() => {
        const deep: unknown[] = [];
        const [, nodes] = collectTouched(() => setPath(raw, path, value, deep));
        syncStoreFromRaw(deep, nodes);
      });
    }
  }

  const api: StoreApi<T> = {
    store: proxy,
    setStore: setStore as SetStoreFunction<T>,
    getState: () => raw,
    name,
  };

  applyMiddlewares(api, middlewares);

  return [api.store, api.setStore, api];
}

// ─── Writes ────────────────────────────────────────────────

/** Write `node[key]` on a raw object and update its readers. */
function assign(node: object, key: PropertyKey, value: unknown): void {
  const prevLength = Array.isArray(node) ? node.length : 0;
  Reflect.set(node, key, value);
  afterWrite(node, key, prevLength);
}

/** Top-level `setStore(fn)`: `produce` is reconciled, other results merged shallowly. */
function setWithFunction<T extends object>(raw: T, fn: (prev: T) => unknown): void {
  batch(() => {
    const [, nodes] = collectTouched(() => {
      const result = fn(raw);
      if (isProduceModifier(fn)) {
        reconcileIntoRaw(raw, result, null, false);
        return;
      }
      if (result === raw) return;
      if (Array.isArray(raw)) {
        if (!Array.isArray(result)) {
          throw new Error("setStore updater of an array store must return an array.");
        }
        raw.length = 0;
        for (const item of result) raw.push(unwrapValue(item));
      } else {
        if (result === null || typeof result !== "object" || Array.isArray(result)) {
          throw new Error("setStore updater must return an object.");
        }
        for (const key of Reflect.ownKeys(result)) {
          Reflect.set(raw, key, unwrapValue(Reflect.get(result, key)));
        }
      }
    });
    nodes.add(raw);
    // A plain function may have changed any object under the state.
    syncStoreFromRaw(isStoreModifier(fn) ? [] : [raw], nodes);
  });
}

function isStoreMiddleware<T extends object>(
  value: CreateStoreOptions | StoreMiddleware<T, object> | undefined,
): value is StoreMiddleware<T, object> {
  return typeof value === "function";
}

function readInitialRaw<T extends object>(store: T | Store<T>): T {
  const raw: unknown = (store as Record<PropertyKey, unknown>)[$RAW];
  return raw !== undefined ? (raw as T) : (store as T);
}

function setPath(target: object, path: PropertyKey[], value: unknown, deep: unknown[]): void {
  let current: object = target;

  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    let next: unknown = Reflect.get(current, key);
    if (next === null || typeof next !== "object") {
      next = {};
      assign(current, key, next);
    }
    current = unwrapValue(next as object);
  }

  const lastKey = path[path.length - 1];

  if (typeof value === "function") {
    const prev: unknown = Reflect.get(current, lastKey);
    const result: unknown = (value as (prev: unknown) => unknown)(prev);
    if (isProduceModifier(value) && isWrappable(prev) && isWrappable(result)) {
      // Keep the current objects: changed fields update, deleted keys go.
      reconcileIntoRaw(prev, result, null, false);
      return;
    }
    // A plain updater may have changed objects under the old or new value.
    if (!isStoreModifier(value)) deep.push(prev, result);
    assign(current, lastKey, unwrapValue(result));
  } else {
    assign(current, lastKey, unwrapValue(value));
  }
}
