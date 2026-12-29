// Compatibility route for older browser bundles. Both URLs use the same reader,
// credit gate and idempotency cache; there is no alternate provider path.
export { POST } from '../photo-scan/route';

// Next.js needs a literal route configuration value for static analysis.
export const maxDuration = 300;
