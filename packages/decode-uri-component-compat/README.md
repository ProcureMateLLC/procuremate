# Expo Router URI decoder compatibility

Expo Router currently uses `query-string` 7, which expects `decode-uri-component`
to export a CommonJS function. The patched upstream decoder, 0.5.1, exports an ESM
default instead. This package exposes that default through the existing CommonJS
contract; it contains no copied decoder implementation.

The root dependency installs this private adapter locally. The `query-string`
override selects the adapter's version, `1.0.0`, so npm reuses that root dependency.
A relative `file:` override inside `query-string` resolves from that dependency's
directory and creates a broken link. The actual decoder is the separately locked
`decode-uri-component-upstream` alias at 0.5.1.

Run `npm run test:dependency-compat` to exercise Expo Router's resolved query-string
dependency with ordinary Unicode parameters and a long malformed input. Mobile
Jest transpiles the ESM dependency, and Metro handles it in the application bundle.
Remove the adapter when Expo Router adopts a compatible patched decoder upstream.
