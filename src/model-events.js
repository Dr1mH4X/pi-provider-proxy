// Pi 1.7 awaits extension listeners in install order. These two events need
// the model's route before *any* listener can issue or await its first request.
// Match on the owning command function (unique per factory/session), using the
// host-exported runner so this also works with Pi's bundled CLI.
const bridgeKey = Symbol.for('@zllf/pi-provider-proxy.model-events.v1');

function installBridge(prototype) {
  const original = prototype.emit;
  const owners = new WeakMap();
  const bridge = { owners, count: 0, dispose };
  function emit(event, ...args) {
    if (event.type === 'session_start' || event.type === 'model_select') {
      const command = this.getCommand('proxy');
      // Pi namespaces commands with duplicate names, e.g. /proxy:1.
      const commands = command ? [command] : this.getRegisteredCommands().filter(c => c.name === 'proxy');
      for (const { handler } of commands) {
        const prepare = owners.get(handler);
        if (prepare) prepare(event, this.createContext());
      }
    }
    return original.call(this, event, ...args);
  }
  function dispose() {
    if (bridge.count === 0 && prototype.emit === emit) prototype.emit = original;
  }
  Object.defineProperty(emit, bridgeKey, { value: bridge });
  prototype.emit = emit;
  return bridge;
}

export function beforeModelListeners(prototype, commandHandler, prepare) {
  const bridge = prototype.emit[bridgeKey] ?? installBridge(prototype);
  bridge.owners.set(commandHandler, prepare);
  bridge.count++;
  return () => {
    if (bridge.owners.delete(commandHandler)) bridge.count--;
    bridge.dispose();
  };
}
