// The user agent's side of the APIs it provides to scripts (#37): Web Locks
// and BroadcastChannel, scoped to the resource's origin and shared by every
// page of that origin open in the user agent. Each realm is a client. Its
// messages are untrusted: ids are its own, and malformed messages are
// dropped. See spec/realm-protocol.md.

const isId = (value) => Number.isSafeInteger(value) && value >= 0;
const modes = new Set(['exclusive', 'shared']);

// A request can be granted when nothing queued is ahead of it, and nothing
// held conflicts with it.
const grantable = (state, mode) =>
	state.queue.length === 0 && (state.held.length === 0 || (mode === 'shared' && state.held.every((lock) => lock.mode === 'shared')));

export class ScriptServices {
	#limit;
	// origin -> name -> { held: [lock], queue: [lock] }
	#locks = new Map();
	// origin -> name -> Set of { client, channelId }
	#channels = new Map();
	#nextClient = 0;

	// limit caps each realm's locks (held or queued) and open channels.
	constructor({ limit = 1000 } = {}) {
		this.#limit = limit;
	}

	// A realm's handle: receive() takes its messages, returning whether they
	// were for these services, and close() releases everything it holds.
	connect(origin, send) {
		const client = { id: `client-${this.#nextClient++}`, origin, send, locks: new Map(), channels: new Map(), closed: false };
		return {
			receive: (message) => this.#receive(client, message),
			close: () => this.#close(client),
		};
	}

	#receive(client, message) {
		const type = message?.type;
		if (typeof type !== 'string' || !(type.startsWith('lock-') || type.startsWith('channel-'))) {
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
					client.send({ type: 'lock-snapshot', queryId: message.queryId, ...this.#snapshot(client.origin) });
				}
				break;
			case 'channel-open':
				this.#open(client, message);
				break;
			case 'channel-post':
				this.#post(client, message);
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

	#state(origin, name) {
		if (!this.#locks.has(origin)) {
			this.#locks.set(origin, new Map());
		}
		const byName = this.#locks.get(origin);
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
		const state = this.#state(client.origin, name);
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
		const state = this.#state(client.origin, lock.name);
		state.held = state.held.filter((held) => held !== lock);
		state.queue = state.queue.filter((queued) => queued !== lock);
		this.#process(client.origin, lock.name);
	}

	// Only a request still waiting can be aborted; a granted one is released.
	#abort(client, lockId) {
		const lock = client.locks.get(lockId);
		const state = lock && this.#state(client.origin, lock.name);
		if (state?.queue.includes(lock)) {
			this.#release(client, lockId);
		}
	}

	// Grants queued requests, in order, while they can be.
	#process(origin, name) {
		const state = this.#state(origin, name);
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
			this.#locks.get(origin).delete(name);
		}
	}

	#snapshot(origin) {
		const held = [];
		const pending = [];
		for (const state of this.#locks.get(origin)?.values() ?? []) {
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
		if (!this.#channels.has(client.origin)) {
			this.#channels.set(client.origin, new Map());
		}
		const byName = this.#channels.get(client.origin);
		if (!byName.has(name)) {
			byName.set(name, new Set());
		}
		const end = { client, channelId, name };
		byName.get(name).add(end);
		client.channels.set(channelId, end);
	}

	// Delivers to every other open channel of the same name and origin, in
	// any realm, as BroadcastChannel does.
	#post(client, { channelId, data }) {
		const from = isId(channelId) && client.channels.get(channelId);
		if (!from || data === undefined) {
			return;
		}
		for (const end of this.#channels.get(client.origin)?.get(from.name) ?? []) {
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
		const ends = this.#channels.get(client.origin)?.get(end.name);
		ends?.delete(end);
		if (ends?.size === 0) {
			this.#channels.get(client.origin).delete(end.name);
		}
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
