// The user agent's side of the provided APIs, with fake realms: every
// message from a realm is untrusted.
import { describe, expect, it } from 'vitest';
import { ScriptServices } from '../src/services.js';

const client = (services, origin = 'https://a.example') => {
	const received = [];
	const handle = services.connect(origin, (message) => received.push(message));
	return { handle, received, send: (message) => handle.receive(message) };
};

describe('script services', () => {
	it('only lets a realm release, abort or post on its own ids', () => {
		const services = new ScriptServices();
		const good = client(services);
		const evil = client(services);
		good.send({ type: 'lock-request', lockId: 1, name: 'r', mode: 'exclusive' });
		expect(good.received).toEqual([{ type: 'lock-granted', lockId: 1 }]);
		evil.send({ type: 'lock-release', lockId: 1 });
		evil.send({ type: 'lock-request', lockId: 1, name: 'r', mode: 'exclusive', ifAvailable: true });
		expect(evil.received).toEqual([{ type: 'lock-unavailable', lockId: 1 }]);
		good.send({ type: 'channel-open', channelId: 1, name: 'c' });
		evil.send({ type: 'channel-open', channelId: 7, name: 'c' });
		evil.send({ type: 'channel-post', channelId: 1, data: 'forged' });
		expect(good.received).toEqual([{ type: 'lock-granted', lockId: 1 }]);
	});

	it('ignores malformed messages', () => {
		const services = new ScriptServices();
		const realm = client(services);
		for (const message of [
			{ type: 'lock-request' },
			{ type: 'lock-request', lockId: -1, name: 'r', mode: 'exclusive' },
			{ type: 'lock-request', lockId: 1.5, name: 'r', mode: 'exclusive' },
			{ type: 'lock-request', lockId: 1, name: 5, mode: 'exclusive' },
			{ type: 'lock-request', lockId: 1, name: 'r', mode: 'weird' },
			{ type: 'lock-request', lockId: 1, name: '-r', mode: 'exclusive' },
			{ type: 'channel-open', channelId: 'x', name: 'c' },
			{ type: 'channel-open', channelId: 1, name: {} },
			{ type: 'lock-query' },
		]) {
			expect(realm.send(message)).toBe(true);
		}
		expect(realm.received).toEqual([]);
		expect(realm.send({ type: 'something-else' })).toBe(false);
	});

	it('grants a duplicate request id only once', () => {
		const services = new ScriptServices();
		const realm = client(services);
		realm.send({ type: 'lock-request', lockId: 1, name: 'r', mode: 'shared' });
		realm.send({ type: 'lock-request', lockId: 1, name: 'q', mode: 'shared' });
		expect(realm.received).toEqual([{ type: 'lock-granted', lockId: 1 }]);
	});

	it('caps how many locks and channels a realm can have', () => {
		const services = new ScriptServices({ limit: 2 });
		const realm = client(services);
		for (const lockId of [1, 2, 3]) {
			realm.send({ type: 'lock-request', lockId, name: `r${lockId}`, mode: 'exclusive' });
		}
		expect(realm.received.map((m) => m.type)).toEqual(['lock-granted', 'lock-granted', 'lock-unavailable']);
		const other = client(services);
		for (const channelId of [1, 2, 3]) {
			realm.send({ type: 'channel-open', channelId, name: 'c' });
		}
		other.send({ type: 'channel-open', channelId: 1, name: 'c' });
		other.send({ type: 'channel-post', channelId: 1, data: 'x' });
		expect(realm.received.filter((m) => m.type === 'channel-message')).toHaveLength(2);
	});
});
