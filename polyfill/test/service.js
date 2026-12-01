// Browser-side helpers for the test service in server.js.
import { inject } from 'vitest';

const base = inject('serviceURL');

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
