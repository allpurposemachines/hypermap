// The V8 host's bootstrap: connects the sandbox bundle (realm, which build.rs
// puts before this) to the user agent through two ops, then removes Deno, so
// scripts see only the web platform and the Hypermap interface. Relative URLs
// resolve against the script's URL (base), as in a worker, though there's no
// location global.
(() => {
	const { core } = Deno;
	core.loadExtScript("ext:deno_web/12_location.js").setLocationHref(base);
	const { op_realm_post, op_realm_receive } = core.ops;
	const port = {
		onmessage: null,
		postMessage(message) {
			op_realm_post(JSON.stringify(message));
		},
	};
	realm.connect(port, { importModule: (url) => import(url) });
	delete globalThis.Deno;
	(async () => {
		for (;;) {
			const message = await op_realm_receive();
			if (message === null) {
				return;
			}
			try {
				port.onmessage?.({ data: JSON.parse(message) });
			} catch (error) {
				console?.error?.(error);
			}
		}
	})();
})();
