// Browser-side helpers for the test service in server.js.
import { inject } from 'vitest';

const base = inject('serviceURL');
export const thirdOrigin = inject('thirdURL');

let counter = 0;

// Defines a resource and returns its URL. spec: { status, type, body,
// headers, redirect, cors, delay, routes: { sub: spec }, methods: { POST: spec } }.
// Inside bodies and redirects, "{base}" is replaced by the resource's URL.
export const define = async (spec) => {
	const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${counter++}`;
	const url = `${base}/r/${id}`;
	const text = JSON.stringify(spec).replaceAll('{base}', url);
	await fetch(`${base}/_define/${id}`, { method: 'PUT', body: text });
	return url;
};

export const requests = async (url) => {
	const id = new URL(url).pathname.split('/')[2];
	const response = await fetch(`${base}/_requests/${id}`);
	return response.json();
};

export const serviceOrigin = new URL(base).origin;

// Somewhere scripts shouldn't be able to reach: at(route) is a URL on a third
// origin, tcp and udp are addresses nothing should contact, and leaks() is
// every route that was reached.
export const outside = async () => {
	const token = Math.random().toString(36).slice(2);
	const { tcp, udp } = await (await fetch(`${base}/_listen/${token}`, { method: 'PUT' })).json();
	return {
		at: (route) => `${thirdOrigin}/leak/${token}/${route}`,
		prefix: `${thirdOrigin}/leak/${token}/`,
		tcp,
		udp,
		leaks: async () => (await fetch(`${base}/_leaks/${token}`)).json(),
	};
};
