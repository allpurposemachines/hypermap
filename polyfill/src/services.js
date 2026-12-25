// The user agent's side of the APIs it provides to scripts (#37): Web Locks,
// BroadcastChannel and storage, shared by every realm of the same scope (see
// scopeOf) open in the user agent. Each realm is a client. Its messages are
// untrusted: ids are its own, and malformed messages are dropped. See
// spec/realm-protocol.md.

const isId = (value) => Number.isSafeInteger(value) && value >= 0;
const modes = new Set(['exclusive', 'shared']);
const storageMethods = new Set(['get', 'set', 'delete', 'clear', 'keys', 'entries']);

const isJsonValue = (value, seen = new Set()) => {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return true;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value);
	}
	if (typeof value !== 'object' || seen.has(value)) {
		return false;
	}
	seen.add(value);
	const prototype = Object.getPrototypeOf(value);
	const ok = Array.isArray(value)
		? value.every((item) => isJsonValue(item, seen))
		: (prototype === Object.prototype || prototype === null) && Object.values(value).every((item) => isJsonValue(item, seen));
	seen.delete(value);
	return ok;
};

// A URL's origin, or null if it's opaque (as a data: URL's is) or there's no
// URL.
export const originOf = (url) => {
	const origin = url ? new URL(url).origin : 'null';
	return origin === 'null' ? null : origin;
};

// What a script shares storage, locks and channels with: other scripts from
// its origin, running for resources of one origin. So a service's own scripts
// share, and a third party's get nothing of the service's. An opaque origin
// is no other script's, so such a script shares only with itself.
export const scopeOf = (resourceURL, scriptURL) => `${originOf(resourceURL)} ${originOf(scriptURL) ?? scriptURL}`;

// Strings compare by UTF-16 code units, as IndexedDB keys do; JavaScript's
// < already does.
const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

// What an entry counts against its scope's quota: its key and its value's
// JSON text, in code units.
const sizeOf = (key, value) => key.length + JSON.stringify(value).length;

// A store that keeps nothing beyond the user agent's lifetime.
export const memoryStore = () => ({
	load: async () => [],
	write: () => {},
});

// A store in the embedding page's IndexedDB, one record per entry, keyed by
// [scope, area, key].
export const indexedDBStore = (indexedDB, name = 'hypermap-script-storage') => {
	let database;
	const open = () => {
		database ??= new Promise((resolve, reject) => {
			const request = indexedDB.open(name, 1);
			request.onupgradeneeded = () => request.result.createObjectStore('entries');
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		return database;
	};
	const done = (request) => new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	return {
		async load(scope) {
			const store = (await open()).transaction('entries').objectStore('entries');
			const range = IDBKeyRange.bound([scope], [scope, []]);
			const [keys, values] = await Promise.all([done(store.getAllKeys(range)), done(store.getAll(range))]);
			return keys.map(([, area, key], index) => [area, key, values[index]]);
		},
		// Writes are queued in order; IndexedDB runs overlapping readwrite
		// transactions in the order they were made.
		write(scope, { method, area, key, value }) {
			open().then((db) => {
				const store = db.transaction('entries', 'readwrite').objectStore('entries');
				if (method === 'set') {
					store.put(value, [scope, area, key]);
				} else if (method === 'delete') {
					store.delete([scope, area, key]);
				} else {
					store.delete(IDBKeyRange.bound([scope, area], [scope, area, []]));
				}
			}).catch((error) => console.log('Hypermap storage:', error));
		},
	};
};

// A request can be granted when nothing queued is ahead of it, and nothing
// held conflicts with it.
const grantable = (state, mode) =>
	state.queue.length === 0 && (state.held.length === 0 || (mode === 'shared' && state.held.every((lock) => lock.mode === 'shared')));

// Storage state for each store: user agents sharing a store share it, so
// they can't disagree about what's stored.
const storageStates = new WeakMap();

// The page's IndexedDB store, shared by every user agent in the page.
let pageStore;
export const defaultStore = () => {
	pageStore ??= globalThis.indexedDB ? indexedDBStore(globalThis.indexedDB) : memoryStore();
	return pageStore;
};

export class ScriptServices {
	#limit;
	// scope -> name -> { held: [lock], queue: [lock] }
	#locks = new Map();
	// scope -> name -> Set of { client, channelId }
	#channels = new Map();
	#nextClient = 0;
	// scope -> { data: area -> key -> value, used, ready }, shared by
	// services with the same store
	#storage;
	#store;
	#quota;

	// limit caps each realm's locks (held or queued) and open channels;
	// quota caps each scope's storage, kept in store.
	constructor({ limit = 1000, quota = 5_000_000, store = memoryStore() } = {}) {
		this.#limit = limit;
		this.#quota = quota;
		this.#store = store;
		if (!storageStates.has(store)) {
			storageStates.set(store, new Map());
		}
		this.#storage = storageStates.get(store);
	}

	// Settles once every storage request so far has been answered.
	async idle() {
		await Promise.all([...this.#storage.values()].map((state) => state.ready));
	}

	// A realm's handle: receive() takes its messages, returning whether they
	// were for these services, and close() releases everything it holds.
	connect(scope, send) {
		const client = { id: `client-${this.#nextClient++}`, scope, send, locks: new Map(), channels: new Map(), closed: false };
		return {
			receive: (message) => this.#receive(client, message),
			close: () => this.#close(client),
		};
	}

	#receive(client, message) {
		const type = message?.type;
		if (typeof type !== 'string' || !(type.startsWith('lock-') || type.startsWith('channel-') || type === 'storage')) {
			return false;
		}
		if (client.closed) {
			return true;
		}
		switch (type) {
			case 'lock-request':
				this.#request(client, message);
				break;
			case 'lock-release':
				if (isId(message.lockId)) {
					this.#release(client, message.lockId);
				}
				break;
			case 'lock-abort':
				if (isId(message.lockId)) {
					this.#abort(client, message.lockId);
				}
				break;
			case 'lock-query':
				if (isId(message.queryId)) {
					client.send({ type: 'lock-snapshot', queryId: message.queryId, ...this.#snapshot(client.scope) });
				}
				break;
			case 'channel-open':
				this.#open(client, message);
				break;
			case 'channel-post':
				this.#post(client, message);
				break;
			case 'storage':
				if (isId(message.requestId)) {
					this.#storageRequest(client, message);
				}
				break;
			case 'channel-close':
				if (isId(message.channelId)) {
					this.#closeChannel(client, message.channelId);
				}
				break;
		}
		return true;
	}

	// -- Locks -------------------------------------------------------------------

	#state(scope, name) {
		if (!this.#locks.has(scope)) {
			this.#locks.set(scope, new Map());
		}
		const byName = this.#locks.get(scope);
		if (!byName.has(name)) {
			byName.set(name, { held: [], queue: [] });
		}
		return byName.get(name);
	}

	#request(client, { lockId, name, mode, ifAvailable = false, steal = false }) {
		if (!isId(lockId) || typeof name !== 'string' || name.startsWith('-') || !modes.has(mode)
			|| typeof ifAvailable !== 'boolean' || typeof steal !== 'boolean' || client.locks.has(lockId)) {
			return;
		}
		if (client.locks.size >= this.#limit) {
			client.send({ type: 'lock-unavailable', lockId });
			return;
		}
		const state = this.#state(client.scope, name);
		const lock = { client, lockId, name, mode };
		if (steal) {
			for (const held of state.held.splice(0)) {
				held.client.locks.delete(held.lockId);
				held.client.send({ type: 'lock-stolen', lockId: held.lockId });
			}
			this.#grant(state, lock);
		} else if (grantable(state, mode)) {
			this.#grant(state, lock);
		} else if (ifAvailable) {
			client.send({ type: 'lock-unavailable', lockId });
		} else {
			client.locks.set(lockId, lock);
			state.queue.push(lock);
		}
	}

	#grant(state, lock) {
		lock.client.locks.set(lock.lockId, lock);
		state.held.push(lock);
		lock.client.send({ type: 'lock-granted', lockId: lock.lockId });
	}

	#release(client, lockId) {
		const lock = client.locks.get(lockId);
		if (!lock) {
			return;
		}
		client.locks.delete(lockId);
		const state = this.#state(client.scope, lock.name);
		state.held = state.held.filter((held) => held !== lock);
		state.queue = state.queue.filter((queued) => queued !== lock);
		this.#process(client.scope, lock.name);
	}

	// Only a request still waiting can be aborted; a granted one is released.
	#abort(client, lockId) {
		const lock = client.locks.get(lockId);
		const state = lock && this.#state(client.scope, lock.name);
		if (state?.queue.includes(lock)) {
			this.#release(client, lockId);
		}
	}

	// Grants queued requests, in order, while they can be.
	#process(scope, name) {
		const state = this.#state(scope, name);
		while (state.queue.length > 0) {
			const next = state.queue[0];
			const free = state.held.length === 0 || (next.mode === 'shared' && state.held.every((lock) => lock.mode === 'shared'));
			if (!free) {
				break;
			}
			state.queue.shift();
			this.#grant(state, next);
		}
		if (state.held.length === 0 && state.queue.length === 0) {
			this.#locks.get(scope).delete(name);
		}
	}

	#snapshot(scope) {
		const held = [];
		const pending = [];
		for (const state of this.#locks.get(scope)?.values() ?? []) {
			held.push(...state.held.map(({ name, mode, client }) => ({ name, mode, clientId: client.id })));
			pending.push(...state.queue.map(({ name, mode, client }) => ({ name, mode, clientId: client.id })));
		}
		return { held, pending };
	}

	// -- Channels ----------------------------------------------------------------

	#open(client, { channelId, name }) {
		if (!isId(channelId) || typeof name !== 'string' || client.channels.has(channelId) || client.channels.size >= this.#limit) {
			return;
		}
		if (!this.#channels.has(client.scope)) {
			this.#channels.set(client.scope, new Map());
		}
		const byName = this.#channels.get(client.scope);
		if (!byName.has(name)) {
			byName.set(name, new Set());
		}
		const end = { client, channelId, name };
		byName.get(name).add(end);
		client.channels.set(channelId, end);
	}

	// Delivers to every other open channel of the same name and scope, in
	// any realm, as BroadcastChannel does.
	#post(client, { channelId, data }) {
		const from = isId(channelId) && client.channels.get(channelId);
		if (!from || data === undefined) {
			return;
		}
		for (const end of this.#channels.get(client.scope)?.get(from.name) ?? []) {
			if (end !== from) {
				end.client.send({ type: 'channel-message', channelId: end.channelId, data });
			}
		}
	}

	#closeChannel(client, channelId) {
		const end = client.channels.get(channelId);
		if (!end) {
			return;
		}
		client.channels.delete(channelId);
		const ends = this.#channels.get(client.scope)?.get(end.name);
		ends?.delete(end);
		if (ends?.size === 0) {
			this.#channels.get(client.scope).delete(end.name);
		}
	}

	// -- Storage -----------------------------------------------------------------

	// Requests for a scope are served in order, once its entries are
	// loaded from the store.
	#storageRequest(client, request) {
		let state = this.#storage.get(client.scope);
		if (!state) {
			state = { data: new Map(), used: 0 };
			state.ready = Promise.resolve(this.#store.load(client.scope)).then((entries) => {
				for (const [area, key, value] of entries) {
					this.#put(state, area, key, value);
				}
			}, (error) => console.log('Hypermap storage:', error));
			this.#storage.set(client.scope, state);
		}
		state.ready = state.ready.then(() => {
			const answer = this.#serve(client.scope, state, request);
			if (!client.closed) {
				client.send({ type: 'storage-result', requestId: request.requestId, ...answer });
			}
		});
	}

	#serve(scope, state, { method, area, key, value }) {
		const error = (name, message) => ({ error: { name, message } });
		if (!storageMethods.has(method)) {
			return error('NotSupportedError', `Unknown storage method ${String(method)}`);
		}
		if (typeof area !== 'string') {
			return error('DataError', 'A storage area\'s name must be a string');
		}
		if (['get', 'set', 'delete'].includes(method) && typeof key !== 'string') {
			return error('DataError', 'A storage key must be a string');
		}
		if (method === 'set' && !isJsonValue(value)) {
			return error('DataError', 'A stored value must be a JSON value');
		}
		const entries = state.data.get(area);
		switch (method) {
			case 'get':
				return entries?.has(key) ? { value: entries.get(key) } : {};
			case 'keys':
			case 'entries': {
				const sorted = [...(entries ?? [])].sort(byKey);
				return { value: method === 'keys' ? sorted.map(([k]) => k) : sorted };
			}
			case 'set': {
				const before = entries?.has(key) ? sizeOf(key, entries.get(key)) : 0;
				if (state.used - before + sizeOf(key, value) > this.#quota) {
					return error('QuotaExceededError', 'The scope\'s storage quota is used up');
				}
				this.#put(state, area, key, value);
				break;
			}
			case 'delete':
				if (!entries?.has(key)) {
					return {};
				}
				state.used -= sizeOf(key, entries.get(key));
				entries.delete(key);
				break;
			case 'clear':
				for (const [k, v] of entries ?? []) {
					state.used -= sizeOf(k, v);
				}
				state.data.delete(area);
				break;
		}
		this.#store.write(scope, { method, area, key, value });
		return {};
	}

	#put(state, area, key, value) {
		if (!state.data.has(area)) {
			state.data.set(area, new Map());
		}
		const entries = state.data.get(area);
		if (entries.has(key)) {
			state.used -= sizeOf(key, entries.get(key));
		}
		entries.set(key, value);
		state.used += sizeOf(key, value);
	}

	#close(client) {
		if (client.closed) {
			return;
		}
		client.closed = true;
		for (const channelId of [...client.channels.keys()]) {
			this.#closeChannel(client, channelId);
		}
		for (const lockId of [...client.locks.keys()]) {
			this.#release(client, lockId);
		}
	}
}
