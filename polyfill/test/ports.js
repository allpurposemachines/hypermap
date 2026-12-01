// A port end that carries only what JSON can: what a native host, which
// passes messages as JSON text, would deliver. It throws on anything JSON
// would change, so a test fails rather than a native host misbehaving.
const roundTrip = (message) => {
	const text = JSON.stringify(message);
	const copy = text === undefined ? undefined : JSON.parse(text);
	if (!sameJSON(message, copy)) {
		throw new TypeError(`Not JSON-safe: ${String(text)}`);
	}
	return copy;
};

const sameJSON = (a, b) => {
	if (a === undefined) {
		return b === undefined;
	}
	if (a === null || typeof a !== 'object') {
		return Object.is(a, b) || (typeof a === 'number' && a === b);
	}
	if (Array.isArray(a)) {
		return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJSON(item, b[i]));
	}
	if (Object.getPrototypeOf(a) !== Object.prototype && Object.getPrototypeOf(a) !== null) {
		return false;
	}
	const keys = Object.keys(a).filter((key) => a[key] !== undefined);
	return b !== null && typeof b === 'object' && keys.length === Object.keys(b).length && keys.every((key) => sameJSON(a[key], b[key]));
};

export const jsonPort = (port) => ({
	postMessage: (message) => port.postMessage(roundTrip(message)),
	get onmessage() {
		return port.onmessage;
	},
	set onmessage(listener) {
		port.onmessage = listener;
	},
	close: () => port.close(),
});
