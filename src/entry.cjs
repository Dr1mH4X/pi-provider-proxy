// Resolve Pi's runner through the extension loader. A native ESM import in a
// source checkout can instead resolve the separate development SDK instance.
const { ExtensionRunner } = require('@earendil-works/pi-coding-agent');
const providerProxy = require('./extension.js').default;

module.exports = pi => providerProxy(pi, ExtensionRunner);
