// The APIs the user agent provides to scripts (#37), in the realm: the Web
// Locks API (navigator.locks), BroadcastChannel, and storage with the shape
// of the KV Storage proposal (storage and StorageArea), carried over the
// realm's port. The user agent scopes them to the resource's origin and the
// script's.
// Messages are JSON, so BroadcastChannel and storage carry JSON values.

const token = Symbol('provided');

const illegal = () => new TypeError('Illegal constructor');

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

export const createProvided = ({ post, DOMException, EventTarget, Event, MessageEvent }) => {
	const requests = new Map();
	const queries = new Map();
	const channels = new Map();
	const storageRequests = new Map();
	let nextStorage = 0;
	let nextLock = 0;
	let nextQuery = 0;
	let nextChannel = 0;

	class Lock {
		#name;
		#mode;

		constructor(key, name, mode) {
			if (key !== token) {
				throw illegal();
			}
			this.#name = name;
			this.#mode = mode;
		}

		get name() {
			return this.#name;
		}

		get mode() {
			return this.#mode;
		}
	}

	class LockManager {
		constructor(key) {
			if (key !== token) {
				throw illegal();
			}
		}

		request(name, ...rest) {
			try {
				return requestLock(name, rest);
			} catch (error) {
				return Promise.reject(error);
			}
		}

		query() {
			const queryId = nextQuery++;
			return new Promise((resolve) => {
				queries.set(queryId, resolve);
				post({ type: 'lock-query', queryId });
			});
		}
	}

	const requestLock = (name, rest) => {
		const [options, callback] = rest.length >= 2 ? rest : [{}, rest[0]];
		if (typeof callback !== 'function') {
			throw new TypeError('request() needs a callback');
		}
		name = String(name);
		const { mode = 'exclusive', ifAvailable = false, steal = false, signal } = options ?? {};
		if (mode !== 'exclusive' && mode !== 'shared') {
			throw new TypeError(`${String(mode)} isn't a lock mode`);
		}
		if (name.startsWith('-')) {
			throw new DOMException('Lock names starting with "-" are reserved', 'NotSupportedError');
		}
		if ((steal && ifAvailable) || (steal && mode !== 'exclusive') || (signal && (steal || ifAvailable))) {
			throw new DOMException('Those lock options can\'t be combined', 'NotSupportedError');
		}
		signal?.throwIfAborted();
		const lockId = nextLock++;
		return new Promise((resolve, reject) => {
			const request = { name, mode, callback, resolve, reject, state: 'waiting' };
			requests.set(lockId, request);
			signal?.addEventListener('abort', () => {
				if (request.state === 'waiting') {
					request.state = 'aborted';
					requests.delete(lockId);
					post({ type: 'lock-abort', lockId });
					reject(signal.reason);
				}
			}, { once: true });
			post({ type: 'lock-request', lockId, name, mode, ifAvailable, steal });
		});
	};

	const run = async (lockId, request, lock) => {
		request.state = lock ? 'held' : 'done';
		let outcome;
		try {
			outcome = { ok: true, value: await request.callback(lock) };
		} catch (error) {
			outcome = { ok: false, error };
		}
		if (lock && request.state === 'held') {
			request.state = 'done';
			requests.delete(lockId);
			post({ type: 'lock-release', lockId });
		}
		// A stolen lock's request has already been rejected.
		if (request.state !== 'stolen') {
			if (outcome.ok) {
				request.resolve(outcome.value);
			} else {
				request.reject(outcome.error);
			}
		}
	};

	class BroadcastChannel extends EventTarget {
		#id;
		#name;
		#closed = false;
		#handlers = { message: null, messageerror: null };

		constructor(name) {
			super();
			if (arguments.length === 0) {
				throw new TypeError('BroadcastChannel needs a name');
			}
			this.#name = String(name);
			this.#id = nextChannel++;
			channels.set(this.#id, this);
			post({ type: 'channel-open', channelId: this.#id, name: this.#name });
		}

		get name() {
			return this.#name;
		}

		postMessage(message) {
			if (this.#closed) {
				throw new DOMException('This channel is closed', 'InvalidStateError');
			}
			if (!isJsonValue(message)) {
				throw new DOMException('A HyperMap BroadcastChannel carries JSON values', 'DataCloneError');
			}
			post({ type: 'channel-post', channelId: this.#id, data: message });
		}

		close() {
			if (this.#closed) {
				return;
			}
			this.#closed = true;
			channels.delete(this.#id);
			post({ type: 'channel-close', channelId: this.#id });
		}

		get onmessage() {
			return this.#handlers.message;
		}

		set onmessage(handler) {
			this.#setHandler('message', handler);
		}

		get onmessageerror() {
			return this.#handlers.messageerror;
		}

		set onmessageerror(handler) {
			this.#setHandler('messageerror', handler);
		}

		#setHandler(type, handler) {
			if (!this.#handlers[`${type}Listener`]) {
				this.#handlers[`${type}Listener`] = (event) => this.#handlers[type]?.call(this, event);
				this.addEventListener(type, this.#handlers[`${type}Listener`]);
			}
			this.#handlers[type] = typeof handler === 'function' ? handler : null;
		}
	}

	// Storage: an async key-value store per named area, as in the KV Storage
	// proposal, with string keys and JSON values.
	const storageRequest = (method, area, key, value) => new Promise((resolve, reject) => {
		const requestId = nextStorage++;
		storageRequests.set(requestId, { resolve, reject });
		post({ type: 'storage', requestId, method, area, key, value });
	});
	const checkKey = (key) => {
		if (typeof key !== 'string') {
			throw new DOMException('Storage keys must be strings', 'DataError');
		}
	};

	class StorageArea {
		#name;

		constructor(name) {
			if (arguments.length === 0) {
				throw new TypeError("Failed to construct 'StorageArea': 1 argument required, but only 0 present.");
			}
			this.#name = String(name);
		}

		async get(key) {
			checkKey(key);
			return storageRequest('get', this.#name, key);
		}

		async set(key, value) {
			checkKey(key);
			if (value === undefined) {
				return this.delete(key);
			}
			if (!isJsonValue(value)) {
				throw new DOMException('Stored values must be JSON values', 'DataCloneError');
			}
			await storageRequest('set', this.#name, key, value);
			return undefined;
		}

		async delete(key) {
			checkKey(key);
			await storageRequest('delete', this.#name, key);
			return undefined;
		}

		async clear() {
			await storageRequest('clear', this.#name);
			return undefined;
		}

		async* keys() {
			yield* await storageRequest('keys', this.#name);
		}

		async* values() {
			for (const [, value] of await storageRequest('entries', this.#name)) {
				yield value;
			}
		}

		async* entries() {
			yield* await storageRequest('entries', this.#name);
		}

		[Symbol.asyncIterator]() {
			return this.entries();
		}

		get [Symbol.toStringTag]() {
			return 'StorageArea';
		}
	}

	const message = (data) => (typeof MessageEvent === 'function'
		? new MessageEvent('message', { data })
		: Object.assign(new Event('message'), { data }));

	// Messages from the user agent for these APIs; returns whether it was one.
	const receive = ({ type, lockId, queryId, channelId, data, held, pending, requestId, value, error }) => {
		switch (type) {
			case 'lock-granted':
			case 'lock-unavailable': {
				const request = requests.get(lockId);
				if (!request || request.state !== 'waiting') {
					if (type === 'lock-granted' && !request) {
						// Granted after it was aborted: give it straight back.
						post({ type: 'lock-release', lockId });
					}
					return true;
				}
				if (type === 'lock-unavailable') {
					requests.delete(lockId);
				}
				run(lockId, request, type === 'lock-granted' ? new Lock(token, request.name, request.mode) : null);
				return true;
			}
			case 'lock-stolen': {
				const request = requests.get(lockId);
				if (request?.state === 'held') {
					request.state = 'stolen';
					requests.delete(lockId);
					request.reject(new DOMException('The lock was stolen', 'AbortError'));
				}
				return true;
			}
			case 'lock-snapshot':
				queries.get(queryId)?.({ held, pending });
				queries.delete(queryId);
				return true;
			case 'channel-message':
				channels.get(channelId)?.dispatchEvent(message(data));
				return true;
			case 'storage-result': {
				const request = storageRequests.get(requestId);
				storageRequests.delete(requestId);
				if (error) {
					request?.reject(new DOMException(String(error.message ?? ''), String(error.name ?? 'Error')));
				} else {
					request?.resolve(value);
				}
				return true;
			}
			default:
				return false;
		}
	};

	return { Lock, LockManager, BroadcastChannel, StorageArea, locks: new LockManager(token), storage: new StorageArea('default'), receive };
};
