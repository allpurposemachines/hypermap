// Installs the polyfill: navigator.hypermap and the interfaces as globals.
import * as hypermap from './index.js';

for (const [name, value] of Object.entries(hypermap)) {
	if (!(name in globalThis)) {
		Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
	}
}

if (globalThis.navigator && !('hypermap' in globalThis.navigator)) {
	Object.defineProperty(globalThis.navigator, 'hypermap', {
		value: new hypermap.HypermapUserAgent(),
		configurable: true,
	});
}
