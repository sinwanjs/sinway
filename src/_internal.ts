/**
 * Sinway — Internal reactive proxy machinery
 *
 * Every plain object or array in a store has one signal per property read so
 * far. Signals hold **raw** values; the proxy wraps objects when it returns
 * them, from a per-object cache, so the same object always gets the same
 * proxy (per mutability). Writes update the signals of the objects they
 * change (write-time), never a sweep from the root.
 */

import { signal, batch, type Signal } from "sinwan/reactivity";

// ─── Symbols ───────────────────────────────────────────────

export const $RAW = Symbol("sinway.store.raw");
export const $PROXY = Symbol("sinway.store.proxy");
export const $IS_MUTABLE = Symbol("sinway.store.is_mutable");
/** Signal key for an object's own keys (`Object.keys`, `in`, `for…in`). */
const $KEYS = Symbol("sinway.store.keys");

// ─── Types ─────────────────────────────────────────────────

export type StoreNode = object;
type RawNode = Record<PropertyKey, unknown>;

// ─── Helpers ───────────────────────────────────────────────

/**
 * Only arrays and plain objects (prototype `Object.prototype`, `null`, or a
 * plain object of another realm) become store nodes. Class instances and
 * built-ins (`Date`, `Map`, `URL`, typed arrays, `File`) are stored as is.
 */
export function isWrappable(value: unknown): value is object {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** WeakMap: raw object → property key → Signal of the raw value. */
const propertySignals = new WeakMap<object, Map<PropertyKey, Signal<unknown>>>();
/** The key list last published by an object's `$KEYS` signal. */
const keySnapshots = new WeakMap<object, readonly PropertyKey[]>();
/** One proxy per raw object and mutability. */
const readonlyProxies = new WeakMap<object, object>();
const mutableProxies = new WeakMap<object, object>();

export function ensureSignals(target: object): Map<PropertyKey, Signal<unknown>> {
  let sigs = propertySignals.get(target);
  if (!sigs) {
    sigs = new Map();
    propertySignals.set(target, sigs);
  }
  return sigs;
}

function isStoreProxy(value: object): boolean {
  return (value as RawNode)[$PROXY] === value;
}

/** Read a property's raw value, tracked (creates its signal on first read). */
export function readProp(target: object, key: PropertyKey): unknown {
  const sigs = ensureSignals(target);
  let sig = sigs.get(key);
  if (!sig) {
    sig = signal(Reflect.get(target, key));
    sigs.set(key, sig);
  }
  return sig.value;
}

function sameKeys(a: readonly PropertyKey[], b: readonly PropertyKey[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Subscribe to an object's own keys. */
function trackKeys(target: object): void {
  const sigs = ensureSignals(target);
  let sig = sigs.get($KEYS);
  if (!sig) {
    sig = signal(0);
    sigs.set($KEYS, sig);
    keySnapshots.set(target, Reflect.ownKeys(target));
  }
  void sig.value;
}

/** Notify `$KEYS` readers when the object's own keys changed. */
function syncKeys(target: object, sigs: Map<PropertyKey, Signal<unknown>>): void {
  const sig = sigs.get($KEYS);
  if (!sig) return;
  const keys = Reflect.ownKeys(target);
  if (sameKeys(keys, keySnapshots.get(target) ?? [])) return;
  keySnapshots.set(target, keys);
  sig.value = (sig.peek() as number) + 1;
}

function setSignal(sigs: Map<PropertyKey, Signal<unknown>>, key: PropertyKey, value: unknown): void {
  const sig = sigs.get(key);
  if (sig) sig.value = value;
}

function syncIndexRange(
  target: readonly unknown[],
  sigs: Map<PropertyKey, Signal<unknown>>,
  from: number,
  to: number,
): void {
  setSignal(sigs, "length", target.length);
  for (let i = from; i < to; i++) setSignal(sigs, String(i), target[i]);
}

/**
 * After `target[key]` was written (or deleted) on the raw object: update the
 * key's signal, an array's `length` and the indexes it gained or lost, and the
 * key list. `prevLength` is the array length before the write.
 */
export function afterWrite(target: object, key: PropertyKey, prevLength: number): void {
  const sigs = propertySignals.get(target);
  if (!sigs) return;
  setSignal(sigs, key, Reflect.get(target, key));
  if (Array.isArray(target) && target.length !== prevLength) {
    syncIndexRange(target, sigs, Math.min(prevLength, target.length), Math.max(prevLength, target.length));
  }
  syncKeys(target, sigs);
}

export function writeProp(target: object, key: PropertyKey, value: unknown): boolean {
  const prevLength = Array.isArray(target) ? target.length : 0;
  if (!Reflect.set(target, key, unwrapValue(value))) return false;
  afterWrite(target, key, prevLength);
  return true;
}

export function deleteProp(target: object, key: PropertyKey): boolean {
  if (!Reflect.deleteProperty(target, key)) return false;
  // The signal stays (set to undefined) so a later write notifies the same readers.
  afterWrite(target, key, Array.isArray(target) ? target.length : 0);
  return true;
}

export function wrapValue<T>(value: T, isMutable = false): T {
  if (isWrappable(value) && !isStoreProxy(value)) {
    return wrap(value, isMutable);
  }
  return value;
}

export function unwrapValue<T>(value: T): T {
  if (isWrappable(value) && isStoreProxy(value)) {
    return (value as RawNode)[$RAW] as T;
  }
  return value;
}

// ─── Write-time sync ───────────────────────────────────────

/**
 * Compare every signal of `target` with the raw object and update the ones
 * that changed (one level, no recursion).
 */
function syncNodeShallow(target: object): void {
  const sigs = propertySignals.get(target);
  if (!sigs) return;
  for (const [key, sig] of sigs) {
    if (key === $KEYS) continue;
    const current = Reflect.get(target, key);
    if (!Object.is(sig.peek(), current)) sig.value = current;
  }
  syncKeys(target, sigs);
}

function syncDeep(value: unknown, visited: Set<object>): void {
  if (!isWrappable(value) || visited.has(value)) return;
  visited.add(value);
  syncNodeShallow(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Reflect.getOwnPropertyDescriptor(value, key);
    if (desc && "value" in desc) syncDeep(desc.value, visited);
  }
}

/**
 * After raw objects were changed directly: update the signals of every object
 * under the `deep` values (whole subtrees, for changes made by user code on raw
 * objects) and of `nodes` (objects known to have changed, one level each).
 * Runs in one `batch`.
 */
export function syncStoreFromRaw(deep: Iterable<unknown>, nodes: Iterable<object> = []): void {
  batch(() => {
    for (const node of nodes) syncNodeShallow(node);
    const visited = new Set<object>();
    for (const value of deep) syncDeep(value, visited);
  });
}

// ─── Array mutation interception ───────────────────────────

const MUTATING_ARRAY_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);

/** `push`/`pop` only change the tail; the others may move every index. */
const TAIL_METHODS = new Set(["push", "pop"]);

function createArrayMethod(target: unknown[], methodName: string, proxy: object): (...args: unknown[]) => unknown {
  const original = Reflect.get(Array.prototype, methodName) as (...args: unknown[]) => unknown;
  return (...args: unknown[]): unknown =>
    batch(() => {
      const prevLength = target.length;
      const result = original.apply(target, args.map(unwrapValue));
      const sigs = propertySignals.get(target);
      if (sigs) {
        const all = !TAIL_METHODS.has(methodName);
        syncIndexRange(
          target,
          sigs,
          all ? 0 : Math.min(prevLength, target.length),
          Math.max(prevLength, target.length),
        );
        syncKeys(target, sigs);
      }
      // `sort`, `reverse`, `fill`, `copyWithin` return the array: give back the proxy.
      return result === target ? proxy : result;
    });
}

// ─── Proxy factory ─────────────────────────────────────────

export function wrap<T extends object>(target: T, isMutable = false): T {
  if (!isWrappable(target) || isStoreProxy(target)) return target;
  const cache = isMutable ? mutableProxies : readonlyProxies;
  const cached = cache.get(target);
  if (cached) return cached as T;

  const proxy: T = new Proxy(target, {
    get(t, key, receiver) {
      if (key === $PROXY) return proxy;
      if (key === $RAW) return t;
      if (key === $IS_MUTABLE) return isMutable;

      const desc = Reflect.getOwnPropertyDescriptor(t, key);
      if (desc) {
        // Getters run with the proxy as `this`, so what they read is tracked.
        if (!("value" in desc)) return desc.get ? desc.get.call(receiver) : undefined;
        // A frozen property must be returned as is (Proxy invariant); it never changes.
        if (!desc.configurable && !desc.writable) return desc.value;
      }

      // Mutating array methods on mutable stores run in one batch.
      if (isMutable && Array.isArray(t) && typeof key === "string" && MUTATING_ARRAY_METHODS.has(key)) {
        return createArrayMethod(t, key, proxy);
      }

      // Inherited members (`Array.prototype.find`, `Symbol.iterator`) are not
      // state: return them untracked. Methods run with the proxy as `this`, so
      // the elements they read stay tracked.
      if (desc === undefined && key in t) {
        return Reflect.get(t, key, receiver);
      }

      return wrapValue(readProp(t, key), isMutable);
    },

    set(t, key, value, receiver) {
      if (!isMutable) {
        throw new Error("Store is read-only. Use setStore() or createMutable().");
      }

      const desc = Reflect.getOwnPropertyDescriptor(t, key);
      if (desc && !("value" in desc)) {
        // An accessor: its setter writes through the proxy (`this`), so the
        // fields it changes notify their readers.
        if (!desc.set) return false;
        desc.set.call(receiver, value);
        return true;
      }

      return batch(() => writeProp(t, key, value));
    },

    deleteProperty(t, key) {
      if (!isMutable) {
        throw new Error("Store is read-only.");
      }
      return batch(() => deleteProp(t, key));
    },

    has(t, key) {
      if (key === $PROXY || key === $RAW || key === $IS_MUTABLE) return true;
      trackKeys(t);
      return Reflect.has(t, key);
    },

    ownKeys(t) {
      trackKeys(t);
      return Reflect.ownKeys(t);
    },

    getOwnPropertyDescriptor(t, key) {
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
  });

  cache.set(target, proxy);
  return proxy;
}

// ─── Reconcile helper (mutates raw in place) ─────────────

/** Objects changed by the running `reconcileIntoRaw` calls (see `collectTouched`). */
let touched: Set<object> | null = null;

/**
 * Run `fn` and return the raw objects that `reconcileIntoRaw` changed during
 * it, so the caller can update their signals.
 */
export function collectTouched<T>(fn: () => T): [T, Set<object>] {
  const outer = touched;
  const nodes = new Set<object>();
  touched = nodes;
  try {
    return [fn(), nodes];
  } finally {
    touched = outer;
    if (outer) for (const node of nodes) outer.add(node);
  }
}

/**
 * Deeply reconcile `source` into `target`, mutating `target` in place.
 * Returns `target`, or `source` when either side is not a plain object/array.
 */
export function reconcileIntoRaw(
  target: unknown,
  source: unknown,
  keyProp: string | null,
  merge: boolean,
): unknown {
  const from = unwrapValue(source);
  if (!isWrappable(target) || !isWrappable(from)) {
    return from;
  }
  // The same object: nothing to write.
  if (target === from) return target;
  touched?.add(target);
  if (Array.isArray(target) && Array.isArray(from)) {
    return reconcileArrays(target, from, keyProp, merge);
  }
  return reconcileObjects(target as RawNode, from as RawNode, keyProp, merge);
}

function reconcileObjects(
  target: RawNode,
  source: RawNode,
  keyProp: string | null,
  merge: boolean,
): RawNode {
  const sourceKeys = Reflect.ownKeys(source);

  for (const k of sourceKeys) {
    const sourceVal = Reflect.get(source, k);
    if (k in target && isWrappable(target[k]) && isWrappable(sourceVal)) {
      target[k] = reconcileIntoRaw(target[k], sourceVal, keyProp, merge);
    } else {
      target[k] = unwrapValue(sourceVal);
    }
  }

  // Remove keys not present in source (unless merging)
  if (!merge) {
    const kept = new Set(sourceKeys);
    for (const k of Reflect.ownKeys(target)) {
      if (!kept.has(k)) {
        delete target[k];
      }
    }
  }

  return target;
}

function reconcileArrays(
  target: unknown[],
  source: unknown[],
  keyProp: string | null,
  merge: boolean,
): unknown[] {
  if (keyProp) {
    // Key-based matching
    const targetMap = new Map<unknown, number>();
    for (let i = 0; i < target.length; i++) {
      const item = target[i];
      if (isWrappable(item) && keyProp in item) {
        targetMap.set(Reflect.get(item, keyProp), i);
      }
    }

    const newArray: unknown[] = [];
    const used = new Set<number>();

    for (const sourceItem of source) {
      const srcItem = unwrapValue(sourceItem);
      if (isWrappable(srcItem) && keyProp in srcItem) {
        const tIdx = targetMap.get(Reflect.get(srcItem, keyProp));
        if (tIdx !== undefined && !used.has(tIdx)) {
          used.add(tIdx);
          newArray.push(reconcileIntoRaw(target[tIdx], srcItem, keyProp, merge));
        } else {
          newArray.push(srcItem);
        }
      } else {
        newArray.push(srcItem);
      }
    }

    target.length = 0;
    for (const item of newArray) {
      target.push(item);
    }
  } else {
    // Positional / reference matching
    let maxLen = Math.max(target.length, source.length);
    for (let i = 0; i < maxLen; i++) {
      if (i < source.length && i < target.length) {
        target[i] = reconcileIntoRaw(target[i], source[i], keyProp, merge);
      } else if (i < source.length) {
        target.push(unwrapValue(source[i]));
      } else {
        target.pop();
        i--; // adjust because length shrank
        maxLen--;
      }
    }
  }

  return target;
}
