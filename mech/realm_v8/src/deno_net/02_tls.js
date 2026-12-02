// Copyright 2018-2026 the Deno authors. MIT license.
// Stands in for deno_net's TLS helpers, which deno_fetch loads for
// Deno.createHttpClient(). Realms have no Deno, so they're never called.
(function () {
const loadTlsKeyPair = () => {
  throw new TypeError("Client certificates aren't supported");
};
return { loadTlsKeyPair };
})();
