export type DispatchUpdate<T> = (f: (oldU: T) => T) => void;
export type DispatchRemove = () => void;

export type KeyofWithoutArrayMethods<T> =
  T extends Array<any> ? keyof T & number : keyof T;

export type UpdateProxy<T> =
  // sub-UpdateProxies at keys
  {
    [K in KeyofWithoutArrayMethods<T>]-?: Omit<T, K> extends T
      ? UpdateProxyRemovable<T[K]>
      : UpdateProxy<T[K]>;
  } & {
    // general methods
    $(f: (oldT: T) => T): void; // shorthand for $apply
    $apply(f: (oldT: T) => T): void;
    $set(newT: T): void;
    $default(newT: T): UpdateProxy<NonNullable<T>>;
    $as<U>(u?: U): UpdateProxy<U>;
    $if<U extends T>(pred: (t: T) => t is U): UpdateProxy<U>; // keep this first!
    $if(pred: (t: T) => boolean): UpdateProxy<T>;
  } &
    // $all (etc.) for arrays
    (T extends (infer E)[]
      ? {
          $all: UpdateProxy<E>;
          $push(...newEs: E[]): void;
          $splice(index: number, deleteCount?: number, ...newEs: E[]): void;
        }
      : {}) &
    // $all for objects
    (T extends { [key: string]: infer E } ? { $all: UpdateProxy<E> } : {});

export type UpdateProxyRemovable<T> = UpdateProxy<T> & {
  $remove: () => void;
};

export function updateProxy<T>(
  dispatchUpdate: DispatchUpdate<T>,
): UpdateProxy<T>;
export function updateProxy<T>(
  dispatchUpdate: DispatchUpdate<T>,
  dispatchRemove: DispatchRemove,
): UpdateProxyRemovable<T>;
export function updateProxy<T>(
  dispatchUpdate: DispatchUpdate<T>,
  dispatchRemove?: DispatchRemove,
): UpdateProxy<T> {
  // Note: Although we want the interface of this function to be safely typed, it is impossible to
  // make its internals safely typed because of the weakness of Proxy's handler types (etc). So we
  // won't particularly try.

  const up: UpdateProxy<T> = new Proxy<UpdateProxy<T>>(
    {
      // these apply all the time and aren't so bad to type
      ...({
        $: dispatchUpdate,
        $apply: dispatchUpdate,
        $set: (newT) => dispatchUpdate(() => newT),
        $default: (newT) => (dispatchUpdate((oldT) => oldT ?? newT), up),
        $as: <U extends T>(u?: U) => up as unknown as UpdateProxy<U>,
        $if: (pred: (t: T) => boolean) => {
          return updateProxy((f: (oldT: T) => T) =>
            dispatchUpdate((oldT) => (pred(oldT) ? f(oldT) : oldT)),
          );
        },
        ...(dispatchRemove && { $remove: dispatchRemove }),
      } as UpdateProxy<T>),

      // these are just for arrays, we won't try to type these
      $push: (...newEs) =>
        dispatchUpdate((oldT: any) => [...oldT, ...newEs] as any),
      $splice: (index, deleteCount = 0, ...newEs) =>
        dispatchUpdate((oldT: any) => {
          const newTs = oldT.slice();
          newTs.splice(index, deleteCount, ...newEs);
          return newTs;
        }),
    },
    {
      get(target, key) {
        // Return cached properties
        if (key in target) {
          return target[key as keyof UpdateProxy<T>];
        }

        // Return special lazy properties (to avoid infinite regress!)
        if (key === "$all") {
          const propProxy = updateProxy(
            atAllObjOrArray(dispatchUpdate as any as DispatchUpdate<T[]>),
          );
          (target as any).$all = propProxy;
          return propProxy;
        }

        // Now we can assume `key` is a key of T and hasn't been cached
        const keyTyped = key as KeyofWithoutArrayMethods<T>;
        const propProxy = updateProxy(
          atObjOrArray(dispatchUpdate, keyTyped),
          // Fun fact: We always provide a remover, even if the property isn't removable.
          // (No way to tell the difference between essential & inessential properties at runtime!)
          // The typing of UpdateProxy itself stops the remover from being called on essential properties.
          removeFromObjOrArray(dispatchUpdate, keyTyped),
        );
        target[keyTyped] = propProxy as any;
        return propProxy;
      },
    },
  );

  return up;
}

const UPDATE_PROXY_CACHE = new WeakMap<
  Function,
  {
    withoutRemove?: UpdateProxy<any>;
    withRemove: WeakMap<Function, UpdateProxyRemovable<any>>;
  }
>();

export function up<T>(dispatchUpdate: DispatchUpdate<T>): UpdateProxy<T>;
export function up<T>(
  dispatchUpdate: DispatchUpdate<T>,
  dispatchRemove: DispatchRemove,
): UpdateProxyRemovable<T>;
export function up<T>(
  dispatchUpdate: DispatchUpdate<T>,
  dispatchRemove?: DispatchRemove,
): UpdateProxy<T> | UpdateProxyRemovable<T> {
  let cached = UPDATE_PROXY_CACHE.get(dispatchUpdate);
  if (!cached) {
    cached = {
      withRemove: new WeakMap<Function, UpdateProxyRemovable<any>>(),
    };
    UPDATE_PROXY_CACHE.set(dispatchUpdate, cached);
  }
  if (dispatchRemove) {
    let cachedWithRemove = cached.withRemove.get(dispatchRemove);
    if (!cachedWithRemove) {
      cachedWithRemove = updateProxy<any>(dispatchUpdate, dispatchRemove);
      cached.withRemove.set(dispatchRemove, cachedWithRemove);
    }
    return cachedWithRemove as UpdateProxyRemovable<T>;
  } else {
    if (!cached.withoutRemove) {
      cached.withoutRemove = updateProxy<any>(dispatchUpdate);
    }
    return cached.withoutRemove as UpdateProxy<T>;
  }
}

function atObjOrArray<T, K extends keyof T>(
  update: DispatchUpdate<T>,
  key: K,
): DispatchUpdate<T[K]> {
  return (f: (oldTK: T[K]) => T[K]) => {
    update((oldT: T) => {
      if (oldT instanceof Array) {
        const newTs = oldT.slice();
        newTs[key as number] = f(newTs[key as number]);
        return newTs as T;
      } else {
        return { ...oldT, [key]: f(oldT[key]) };
      }
    });
  };
}

// this (internal) function is not well typed; it should only be called when `Omit<T, K> extends T`.
function removeFromObjOrArray<T, K extends keyof T>(
  update: DispatchUpdate<T>,
  key: K,
): () => void {
  return () => {
    update((oldT: T) => {
      if (oldT instanceof Array) {
        const newTs = oldT.slice();
        newTs.splice(key as number, 1);
        return newTs as T;
      } else {
        const newT = { ...oldT };
        delete newT[key];
        return newT as T;
      }
    });
  };
}

// this (internal) function is not well typed.
type ObjOrArrayElement<T> = T extends (infer E)[]
  ? E
  : T extends { [key: string]: infer E }
    ? E
    : never;
function atAllObjOrArray<T>(
  update: DispatchUpdate<T>,
): DispatchUpdate<ObjOrArrayElement<T>> {
  return (f: (oldTElem: ObjOrArrayElement<T>) => ObjOrArrayElement<T>) => {
    update((oldT) => {
      if (oldT instanceof Array) {
        return oldT.map(f) as T;
      } else {
        const result: { [key: string]: ObjOrArrayElement<T> } = {};
        for (const key in oldT) {
          result[key] = f(oldT[key] as ObjOrArrayElement<T>);
        }
        return result as T;
      }
    });
  };
}

export function updateWithUP<T>(
  oldT: T,
  callback: (tUP: UpdateProxy<T>) => void,
): T {
  let newT = oldT;
  const tUP = updateProxy<T>((f) => (newT = f(newT)));
  callback(tUP);
  return newT;
}
