// The V8 host's bootstrap: connects the sandbox bundle (realmSource, which
// build.rs puts before this) to the user agent through two ops, then
// removes Deno, so scripts see only the web platform and the Hypermap
// interface.
(() => {
	const { core } = Deno;
	const { op_realm_post, op_realm_receive } = core.ops;
	// Uncaught errors in timers, microtasks and promises are reported, not
	// fatal, as in a browser.
	core.setReportExceptionCallback((error) => console?.error?.(error));
	core.setUnhandledPromiseRejectionHandler(() => true);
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
