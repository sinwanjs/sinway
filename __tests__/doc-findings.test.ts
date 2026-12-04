/**
 * Issues found while writing the agent docs (sinway 1.1.0), one block each.
 * See sinwan-agent/sinway/sinway-doc-findings.md.
 */

import { describe, expect, it, mock } from "bun:test";
import { batch, effect, nextTick } from "sinwan/reactivity";
import {
  applyJson0,
  createJSONStorage,
  createMutable,
  createStore,
  modifyMutable,
  persist,
  persistStore,
  produce,
  reconcile,
  temporal,
  unwrap,
  type OtOpEvent,
  type StateStorage,
  type StoreMiddleware,
} from "../src/index.ts";

type Todo = { id: number; title: string; done: boolean };

function memoryStorage(initial: Record<string, string> = {}): StateStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("1. one proxy per object", () => {
  it("replacing an array keeps the proxies of its items", () => {
    const [state, setState] = createStore({ todos: [{ id: 1, title: "a", done: false }] as Todo[] });
    const first = state.todos[0];
    setState("todos", (list) => [...list, { id: 2, title: "b", done: false }]);
    expect(state.todos[0]).toBe(first);
  });

  it("a produced update keeps unchanged objects", () => {
    const [state, setState] = createStore({ todos: [{ id: 1, title: "a", done: false }] as Todo[], n: 0 });
    const first = state.todos[0];
    setState(produce((draft: { todos: Todo[]; n: number }) => {
      draft.n = 1;
    }));
    expect(state.todos[0]).toBe(first);
    expect(state.n).toBe(1);
  });

  it("the same raw object gets the same proxy per mutability", () => {
    const raw = { x: 1 };
    expect(createMutable(raw)).toBe(createMutable(raw));
    const [a] = createStore(raw);
    const [b] = createStore(raw);
    expect(a).toBe(b);
    expect(a).not.toBe(createMutable(raw));
  });
});

describe("2. no stale reads after a replacement", () => {
  it("a path write after replacing the parent updates readers of the item", () => {
    const [state, setState] = createStore({ todos: [{ id: 1, title: "a", done: false }] as Todo[] });
    const first = state.todos[0];
    const seen: boolean[] = [];
    effect(() => {
      seen.push(first.done);
    });
    batch(() => {
      setState("todos", (list) => [...list, { id: 2, title: "b", done: false }]);
      setState("todos", 0, "done", true);
    });
    expect(state.todos[0].done).toBe(true);
    expect(seen).toEqual([false, true]);
  });

  it("a plain updater that mutates nested raw objects notifies their readers", () => {
    const [state, setState] = createStore({ todos: [{ id: 1, title: "a", done: false }] as Todo[] });
    const first = state.todos[0];
    const titles: string[] = [];
    effect(() => {
      titles.push(first.title);
    });
    setState("todos", (list) => {
      list[0].title = "A";
      return list;
    });
    expect(titles).toEqual(["a", "A"]);
  });

  it("modifyMutable with a plain modifier notifies nested readers", () => {
    const state = createMutable({ user: { profile: { name: "a" } } });
    const profile = state.user.profile;
    const names: string[] = [];
    effect(() => {
      names.push(profile.name);
    });
    modifyMutable(state, (raw) => {
      raw.user.profile.name = "b";
      return raw;
    });
    expect(names).toEqual(["a", "b"]);
  });
});

describe("3. only plain objects and arrays are proxied", () => {
  class Point {
    #x: number;
    constructor(x: number) {
      this.#x = x;
    }
    get x(): number {
      return this.#x;
    }
  }

  it("built-ins and class instances are stored as is", () => {
    const [state] = createStore({
      url: new URL("https://a.example/b"),
      bytes: new Uint8Array([1, 2]),
      point: new Point(3),
    });
    expect(state.url.href).toBe("https://a.example/b");
    expect(state.bytes[1]).toBe(2);
    expect(Array.from(state.bytes.subarray(0, 1))).toEqual([1]);
    expect(state.point.x).toBe(3);
    expect(state.point).toBeInstanceOf(Point);
  });

  it("frozen objects with nested objects can be read", () => {
    const [state] = createStore({ cfg: Object.freeze({ a: { b: 1 } }) });
    expect(state.cfg.a.b).toBe(1);
  });

  it("an object without prototype is a store node", () => {
    const bag: Record<string, number> = Object.create(null);
    bag.n = 1;
    const state = createMutable({ bag });
    const seen: number[] = [];
    effect(() => {
      seen.push(state.bag.n);
    });
    state.bag.n = 2;
    return nextTick().then(() => expect(seen).toEqual([1, 2]));
  });

  it("an accessor without getter reads undefined, one without setter rejects writes", () => {
    const target = {};
    Object.defineProperty(target, "writeOnly", { set: () => {}, enumerable: true, configurable: true });
    Object.defineProperty(target, "readOnly", { get: () => 1, enumerable: true, configurable: true });
    const state = createMutable(target as { writeOnly?: number; readOnly: number });
    expect(state.writeOnly).toBeUndefined();
    expect(Reflect.set(state, "readOnly", 2)).toBe(false);
  });
});

describe("4. object keys are tracked", () => {
  it("Object.keys and in rerun when setState adds or removes keys", () => {
    const [state, setState] = createStore<{ byId: Record<string, number> }>({ byId: { a: 1 } });
    const keys: string[] = [];
    const has: boolean[] = [];
    effect(() => {
      keys.push(Object.keys(state.byId).join());
    });
    effect(() => {
      has.push("b" in state.byId);
    });
    setState("byId", "b", 2);
    setState("byId", "a", 5); // same keys
    setState("byId", reconcile({ b: 2 }));
    expect(keys).toEqual(["a", "a,b", "b"]);
    // `in` reruns when any key is added or removed (tracked per object).
    expect(has).toEqual([false, true, true]);
  });

  it("array methods update key readers", () => {
    const list = createMutable([1, 2]);
    const keys: number[] = [];
    effect(() => {
      keys.push(Object.keys(list).length);
    });
    list.push(3);
    list.sort((a, b) => b - a);
    expect(keys).toEqual([2, 3]);
    expect(list.sort()).toBe(list); // sort returns the proxy
  });
});

describe("5. mutable arrays: index and length writes", () => {
  it("an index append is visible to .map and JSON", () => {
    const state = createMutable({ list: [1] });
    const mapped: string[] = [];
    effect(() => {
      mapped.push(state.list.map(String).join());
    });
    state.list[state.list.length] = 2;
    return nextTick().then(() => {
      expect(mapped).toEqual(["1", "1,2"]);
      expect(JSON.stringify(state.list)).toBe("[1,2]");
    });
  });

  it("createStore path appends and truncations update length and indexes", () => {
    const [state, setState] = createStore({ list: ["a", "b"] });
    expect(state.list[1]).toBe("b");
    setState("list", "length", 1);
    expect(state.list[1]).toBeUndefined();
    expect(state.list.length).toBe(1);
  });
});

describe("6. produce at the top level keeps deletions", () => {
  it("deleted keys are removed", () => {
    const [state, setState] = createStore<{ a?: number; b: number }>({ a: 1, b: 2 });
    setState(produce((draft: { a?: number; b: number }) => {
      delete draft.a;
    }));
    expect(JSON.stringify(unwrap(state))).toBe('{"b":2}');
  });

  it("at a path, the branch keeps its object and loses deleted keys", () => {
    const [state, setState] = createStore({ user: { name: "a", nick: "n" } as { name: string; nick?: string } });
    const user = state.user;
    setState("user", produce((draft: { name: string; nick?: string }) => {
      draft.name = "b";
      delete draft.nick;
    }));
    expect(state.user).toBe(user);
    expect(JSON.stringify(unwrap(state.user))).toBe('{"name":"b"}');
  });

  it("produce copies plain data only", () => {
    const when = new Date(0);
    const [state, setState] = createStore({ when, n: 0 });
    setState(produce((draft: { when: Date; n: number }) => {
      draft.n = 1;
    }));
    expect(state.when).toBe(when);
  });
});

describe("7. undo removes keys", () => {
  it("patches mode: an added key and a nested added key are removed", () => {
    type S = { a: number; b?: number; items: { id: number; tag?: string }[] };
    const initial: S = { a: 1, items: [{ id: 1 }] };
    const [state, setState, api] = createStore(initial, temporal());
    setState({ b: 2 });
    setState("items", 0, "tag", "x");
    api.temporal.undo();
    api.temporal.undo();
    expect(JSON.stringify(unwrap(state))).toBe('{"a":1,"items":[{"id":1}]}');
    api.temporal.redo();
    expect(state.b).toBe(2);
  });

  it("a partialized slice: keys outside it stay, keys removed from it go", () => {
    type S = { draft: string; doc: { title: string; extra?: number } };
    const initial: S = { draft: "x", doc: { title: "t" } };
    const [state, setState, api] = createStore(initial, temporal({ partialize: (s) => ({ doc: s.doc }) }));
    setState("doc", "extra", 1);
    setState("draft", "y"); // outside the slice: not recorded
    api.temporal.undo();
    expect(JSON.stringify(unwrap(state))).toBe('{"draft":"y","doc":{"title":"t"}}');
  });

  it("a non-object slice is rejected with a clear error", () => {
    const [, setState, api] = createStore({ n: 0 }, temporal({ partialize: (s) => s.n }));
    setState("n", 1);
    expect(() => api.temporal.undo()).toThrow("partialize must return an object");
  });

  it("OT: a remote op that deletes a key is applied", () => {
    const initial: { a: number; extra?: number } = { a: 1, extra: 2 };
    const [state, , api] = createStore(initial, temporal({ mode: "ot" }));
    api.temporal.receiveRemote([{ p: ["extra"], od: 2 }]);
    expect(JSON.stringify(unwrap(state))).toBe('{"a":1}');
  });
});

describe("8. undo and redo keep a paused history paused", () => {
  it.each(["patches", "ot"] as const)("%s mode", (mode) => {
    const [, setState, api] = createStore({ n: 0 }, temporal({ mode }));
    setState("n", 1);
    setState("n", 2);
    api.temporal.pause();
    api.temporal.undo();
    setState("n", 9);
    expect(api.temporal.getPast().length).toBe(1);
    api.temporal.resume();
    setState("n", 10);
    expect(api.temporal.getPast().length).toBe(2);
  });
});

describe("9. partialize may return store objects", () => {
  it("in-place changes are recorded", () => {
    type S = { todos: Todo[] };
    const initial: S = { todos: [{ id: 1, title: "a", done: false }] };
    const [state, setState, api] = createStore(initial, temporal({ partialize: (s) => ({ todos: s.todos }) }));
    setState("todos", 0, "done", true);
    expect(api.temporal.canUndo()).toBe(true);
    api.temporal.undo();
    expect(state.todos[0].done).toBe(false);
  });
});

describe("10. OT: undo before ack", () => {
  it("two clients and a server agree after an undo before the ack", async () => {
    type Doc = { title: string; body: string };
    const server: { doc: unknown; log: OtOpEvent[] } = { doc: { title: "t", body: "b" }, log: [] };
    const clients: ((event: OtOpEvent) => void)[] = [];
    const send = (event: OtOpEvent): void => {
      server.doc = applyJson0(server.doc, event.op);
      server.log.push(event);
      queueMicrotask(() => clients.forEach((deliver) => deliver(event)));
    };
    const make = (id: string) => {
      const initial: Doc = { title: "t", body: "b" };
      const [doc, setDoc, api] = createStore(initial, temporal({ mode: "ot", clientId: id, onOp: send }));
      clients.push((event) => api.temporal.receiveRemote(event.op, event));
      return { doc, setDoc, api };
    };
    const alice = make("alice");
    const bob = make("bob");
    alice.setDoc("title", "T");
    alice.api.temporal.undo(); // before the echo
    await Promise.resolve();
    await Promise.resolve();
    expect(unwrap(alice.doc)).toEqual(server.doc as Doc);
    expect(unwrap(bob.doc)).toEqual(server.doc as Doc);
    expect(alice.api.temporal.getPending()).toEqual([]);
  });
});

describe("11. persist loads synchronously from sync storage", () => {
  it("the stored state is there right after createStore", () => {
    const storage = memoryStorage({ c: JSON.stringify({ state: { count: 5 }, version: 0 }) });
    const [state, , api] = createStore({ count: 0 }, persist({ name: "c", storage: createJSONStorage(() => storage) }));
    expect(state.count).toBe(5);
    expect(api.persist.hasHydrated()).toBe(true);
  });

  it("writes made during an async load are replayed on the loaded state and saved", async () => {
    const data = new Map([["c", JSON.stringify({ state: { count: 5, theme: "dark" }, version: 0 })]]);
    const storage: StateStorage = {
      getItem: async (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
      removeItem: (key) => {
        data.delete(key);
      },
    };
    const [state, setState, api] = createStore(
      { count: 0, theme: "light" },
      persist({ name: "c", storage: createJSONStorage(() => storage) }),
    );
    setState("count", (n) => n + 1);
    expect(data.get("c")).toBe(JSON.stringify({ state: { count: 5, theme: "dark" }, version: 0 })); // not saved yet
    await api.persist.rehydrate();
    expect(JSON.stringify(unwrap(state))).toBe('{"count":6,"theme":"dark"}');
    expect(data.get("c")).toBe('{"state":{"count":6,"theme":"dark"},"version":0}');
  });

  it("an async migrate keeps writes made meanwhile", async () => {
    const storage = memoryStorage({ c: JSON.stringify({ state: { count: 5 }, version: 1 }) });
    const [state, setState, api] = createStore(
      { count: 0, extra: "" },
      persist({
        name: "c",
        version: 2,
        storage: createJSONStorage(() => storage),
        migrate: async (old) => ({ count: (old as { count: number }).count * 10, extra: "" }),
      }),
    );
    setState("extra", "typed");
    await api.persist.rehydrate();
    expect(JSON.stringify(unwrap(state))).toBe('{"count":50,"extra":"typed"}');
  });

  it("a failed async load keeps and saves writes made meanwhile", async () => {
    const data = new Map<string, string>();
    const storage: StateStorage = {
      getItem: async () => {
        throw new Error("offline");
      },
      setItem: (key, value) => {
        data.set(key, value);
      },
      removeItem: () => {},
    };
    const failures: unknown[] = [];
    const [state, setState, api] = createStore(
      { count: 0 },
      persist({
        name: "c",
        storage: createJSONStorage(() => storage),
        onRehydrateStorage: () => (_state, error) => failures.push(error),
      }),
    );
    setState("count", 2);
    await api.persist.rehydrate();
    await Promise.resolve();
    expect(state.count).toBe(2);
    expect(data.get("c")).toBe('{"state":{"count":2},"version":0}');
    expect(failures.length).toBeGreaterThan(0);
  });

  it("a storage whose getItem throws synchronously finishes with the error", () => {
    const failures: unknown[] = [];
    const storage: StateStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {},
      removeItem: () => {},
    };
    const [, , api] = createStore(
      { count: 0 },
      persist({ name: "c", storage: createJSONStorage(() => storage), onRehydrateStorage: () => (_s, e) => failures.push(e) }),
    );
    expect(api.persist.hasHydrated()).toBe(true);
    expect(failures).toHaveLength(1);
  });

  it("a rejected async save is reported", async () => {
    const error = mock(() => {});
    const prev = console.error;
    console.error = error;
    try {
      const storage: StateStorage = {
        getItem: () => null,
        setItem: async () => {
          throw new Error("quota");
        },
        removeItem: () => {},
      };
      const [, setState] = persistStore({ n: 0 }, { name: "q", storage: createJSONStorage(() => storage) });
      setState("n", 1);
      await Promise.resolve();
      await Promise.resolve();
      expect(error).toHaveBeenCalled();
    } finally {
      console.error = prev;
    }
  });
});

describe("13–14. middleware types", () => {
  it("the handle is typed with the middleware fields; options infer the store type", () => {
    type Prefs = { theme: string; size: number; draft: string };
    const initial: Prefs = { theme: "light", size: 14, draft: "" };
    const storage = memoryStorage();
    const [, setPrefs, api] = createStore(
      initial,
      persist({
        name: "prefs",
        storage: createJSONStorage(() => storage),
        partialize: (state) => ({ theme: state.theme, size: state.size }),
      }),
      temporal({ partialize: (state) => ({ theme: state.theme }) }),
    );
    setPrefs("theme", "dark");
    api.temporal.undo();
    api.persist.clearStorage();
    expect(api.getState().theme).toBe("light");

    const [, , named] = createStore({ n: 1 }, { name: "x" }, temporal());
    expect(named.name).toBe("x");
    expect(named.temporal.canUndo()).toBe(false);

    const [, , plain] = createStore({ n: 1 });
    // @ts-expect-error no middleware, no persist field
    expect(plain.persist).toBeUndefined();

    const logger: StoreMiddleware<{ n: number }> = () => {};
    // @ts-expect-error a middleware for another state shape
    createStore({ n: 1 }, temporal<{ other: string }>({ partialize: (s) => s.other }), logger);
  });
});
