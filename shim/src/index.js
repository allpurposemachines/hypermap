import { HypermapShim } from './hypermap_shim.js';
globalThis.HypermapShim = HypermapShim;

// User agents never send Referer; this covers navigation, fetch() and script imports
const referrerMeta = document.createElement('meta');
referrerMeta.name = 'referrer';
referrerMeta.content = 'no-referrer';
document.head.prepend(referrerMeta);

// Turns prefetch, preload and preconnect rels into the browser's own link hints
function addResourceHints(node) {
	const { href, method = 'GET', rels } = node.attributes;
	if (typeof href === 'string' && Array.isArray(rels)) {
		const url = new URL(href, window.location.href);
		for (const rel of rels) {
			const isFetchHint = rel === 'prefetch' || rel === 'preload';
			if (!(isFetchHint && method === 'GET') && rel !== 'preconnect') {
				continue;
			}
			const link = document.createElement('link');
			link.rel = rel;
			link.href = rel === 'preconnect' ? url.origin : url.href;
			if (rel === 'preload') {
				link.as = 'fetch';
				link.crossOrigin = 'anonymous';
			}
			link.dataset.hypermapHint = '';
			document.head.append(link);
		}
	}
	const children = node.innerMap?.values() ?? node.innerArray ?? [];
	for (const child of children) {
		addResourceHints(child);
	}
}

globalThis.setHypermap = function(mapNode) {
	globalThis.hypermap = new HypermapShim.Hypermap(mapNode);
	globalThis.hypermap.parentNode = globalThis;
	addResourceHints(globalThis.hypermap);
	return globalThis.hypermap.start();
};

const pre = document.body.querySelector('pre');
if (pre) {
	globalThis
		.setHypermap(HypermapShim.Hypermap.fromJSON(pre.innerHTML))
		.then(() => {
			const message = {
				type: 'mutation',
				data: globalThis.hypermap.toView()
			};
			parent.window.postMessage(JSON.stringify(message), "*");
		});
} else {
	console.log('No pre element');
}

globalThis.HypermapHelpers = {
	navTo: (url) => {
		window.location.assign(url);
	}
};

globalThis.addEventListener('mutation', (_event) => {
	if(pre) {
		pre.innerText = JSON.stringify(globalThis.hypermap?.toView(), null, 2);
	}
	const message = {
		type: 'mutation',
		data: globalThis.hypermap?.toView()
	};
	parent.window.postMessage(JSON.stringify(message), "*");
})

// Form data is the control's contents without attributes, at any depth
function controlData(control) {
	return JSON.parse(
		JSON.stringify(control.toView(), (key, value) => key === '#' ? undefined : value),
	);
}

globalThis.addEventListener('use', (event) => {
	if (event.defaultPrevented) {
		return;
	}

	const control = event.detail.target;
	const attrs = control.attributes;
	if (attrs.href) {
		if (attrs.method) {
			fetch(attrs.href,
				{
					method: attrs.method,
					headers: {'Content-Type': 'application/json'},
					body: JSON.stringify(controlData(control))
				}).then(response => {
					HypermapHelpers.navTo(response.url);
				});
		} else {
			const url = new URL(attrs.href, window.location.href);
			for (const [key, value] of Object.entries(controlData(control))) {
				url.searchParams.set(key, value);
			}
			HypermapHelpers.navTo(url.toString());
		}
	}
});

globalThis.addEventListener('message', event => {
	const data = JSON.parse(event.data);
	if (data.type == 'use') {
		globalThis.hypermap.use(data.path);
	}
	if (data.type == 'input') {
		globalThis.hypermap.input(data.path, data.value);
	}
});
