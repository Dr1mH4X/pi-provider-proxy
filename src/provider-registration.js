export function restoreProviderRegistrations(pi, activated) {
  for (const { id, previousProvider } of [...activated].reverse()) {
    if (previousProvider) pi.registerProvider(previousProvider);
    else pi.unregisterProvider(id);
  }
}
