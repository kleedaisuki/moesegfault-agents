const scopeBrand = Symbol("actor_operation_scope");
export interface OperationScope {
  readonly [scopeBrand]: true;
}
const queues = new WeakMap<object, Promise<void>>();
const active = new WeakMap<object, OperationScope>();

export async function withOperation<T>(
  state: object,
  action: (scope: OperationScope) => Promise<T> | T,
  inherited?: OperationScope,
): Promise<T> {
  // Only the active authority can reenter; an inherited stale scope queues normally.
  if (inherited && active.get(state) === inherited) return action(inherited);
  const previous = queues.get(state) ?? Promise.resolve();
  let release!: () => void;
  const completed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => completed);
  queues.set(state, tail);
  await previous;
  const scope = Object.freeze({ [scopeBrand]: true as const });
  active.set(state, scope);
  try {
    return await action(scope);
  } finally {
    active.delete(state);
    release();
    if (queues.get(state) === tail) queues.delete(state);
  }
}
