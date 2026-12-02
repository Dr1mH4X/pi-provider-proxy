const guardKey = Symbol('provider-proxy registry guard');
const registrations = new WeakMap();

function installMethod(prototype, name) {
  const original = prototype[name];
  if (typeof original !== 'function') return;
  const wrapped = function (...args) {
    registrations.get(this)?.(args[0], name);
    return original.apply(this, args);
  };
  Object.defineProperty(wrapped, guardKey, { value: original });
  prototype[name] = wrapped;
}

export function installRegistryGuard(registry, guard) {
  const prototype = Object.getPrototypeOf(registry);
  if (!prototype) return () => {};
  if (!prototype.stream?.[guardKey]) {
    for (const name of ['stream', 'streamSimple', 'complete']) installMethod(prototype, name);
  }
  registrations.set(registry, guard);
  return () => registrations.delete(registry);
}
