/**
 * Sinway — Modifiers
 *
 * produce  : Immer-style draft for mutation-style updates.
 * reconcile: reconcile an incoming snapshot against existing state.
 *
 * Both return marked functions: the store applies a produced value by
 * reconciling it into the current objects (deletions kept, unchanged objects
 * reused), and a reconcile modifier writes in place.
 */

import { isWrappable, reconcileIntoRaw, unwrapValue } from "./_internal.ts";
import { createMutable } from "./mutable.ts";
import { unwrap } from "./unwrap.ts";

const RECONCILE_MARK = Symbol("sinway.reconcile");
const PRODUCE_MARK = Symbol("sinway.produce");

type Marked = { [RECONCILE_MARK]?: true; [PRODUCE_MARK]?: true };

// ─── produce ───────────────────────────────────────────────

/** Copy arrays and plain objects (getters kept); anything else is shared. */
function deepClone<T>(value: T): T {
  if (!isWrappable(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item: unknown) => deepClone(item)) as T;
  }
  const clone: Record<PropertyKey, unknown> = Object.create(Object.getPrototypeOf(value));
  for (const key of Reflect.ownKeys(value)) {
    const desc = Reflect.getOwnPropertyDescriptor(value, key);
    if (!desc) continue;
    if ("value" in desc) {
      clone[key] = deepClone(desc.value);
    } else {
      Object.defineProperty(clone, key, desc);
    }
  }
  return clone as T;
}

/**
 * Create a store modifier that applies changes by mutating a draft.
 *
 * The draft is a mutable copy of the current value; the original is never
 * touched. The store then reconciles the result into its objects: changed
 * fields update, deleted keys are removed, unchanged objects keep their proxy.
 *
 * @example
 * setState(produce((draft) => { draft.count += 1; }));
 */
export function produce<T extends object>(
  fn: (state: T) => void,
): (state: T) => T {
  const modifier = (state: T): T => {
    const draft = createMutable(deepClone(unwrapValue(state)));
    fn(draft);
    return unwrap(draft);
  };
  (modifier as Marked)[PRODUCE_MARK] = true;
  return modifier;
}

/** Internal: a modifier made by `produce` (its result is reconciled, not assigned). */
export function isProduceModifier(fn: unknown): boolean {
  return typeof fn === "function" && (fn as Marked)[PRODUCE_MARK] === true;
}

// ─── reconcile ─────────────────────────────────────────────

interface ReconcileOptions {
  key?: string | null;
  merge?: boolean;
}

/**
 * Create a store modifier that reconciles existing state with a new value.
 *
 * By default array items are matched by `"id"` when possible.
 * When merge is true updates are pushed deeper; when false non-matching
 * branches are replaced and missing keys removed.
 *
 * @example
 * setState(reconcile({ todos: newTodos }));
 * setState("todos", reconcile(newTodos, { key: "id" }));
 */
export function reconcile<T>(
  value: T,
  options?: ReconcileOptions,
): (state: T) => T {
  const modifier = (state: T): T =>
    reconcileIntoRaw(
      unwrapValue(state),
      value,
      options == null || options.key === undefined ? "id" : options.key,
      options?.merge ?? false,
    ) as T;
  (modifier as Marked)[RECONCILE_MARK] = true;
  return modifier;
}

/** Internal: check if a value is a reconcile modifier. */
export function isReconcileModifier(fn: unknown): boolean {
  return typeof fn === "function" && (fn as Marked)[RECONCILE_MARK] === true;
}

/** Internal: a modifier made by `produce` or `reconcile` (no deep sync needed). */
export function isStoreModifier(fn: unknown): boolean {
  return isProduceModifier(fn) || isReconcileModifier(fn);
}
