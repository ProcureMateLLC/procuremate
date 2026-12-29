import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Script, createContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

interface HeaderEntry {
  key: string;
  value: string;
}

interface HeaderRule {
  headers: HeaderEntry[];
}

interface NextConfig {
  headers: () => Promise<HeaderRule[]>;
}

function loadProductionConfig(): NextConfig {
  const source = readFileSync(resolve(process.cwd(), 'next.config.js'), 'utf8');
  const module = { exports: {} as unknown };
  const identityPlugin = () => (config: NextConfig) => config;
  const context = createContext({
    module,
    exports: module.exports,
    process: { env: { NODE_ENV: 'production' } },
    require: (request: string): unknown => {
      if (request === './lib/pwa/runtime-caching') return { staticOnlyRuntimeCaching: [] };
      if (request === '@ducanh2912/next-pwa') return { default: identityPlugin };
      if (request === '@next/bundle-analyzer') return identityPlugin;
      if (request === '@sentry/nextjs') {
        return { withSentryConfig: (config: NextConfig) => config };
      }
      throw new Error(`Unexpected next.config.js dependency: ${request}`);
    },
  });

  new Script(source, { filename: 'next.config.js' }).runInContext(context);
  return module.exports as NextConfig;
}

function directives(header: string): Map<string, string[]> {
  return new Map(
    header.split(';').map((entry) => {
      const [name = '', ...sources] = entry.trim().split(/\s+/);
      return [name, sources];
    }),
  );
}

describe('production CSP header', () => {
  it('allows only the exact Cloudflare Web Analytics script host', async () => {
    const rules = await loadProductionConfig().headers();
    const csp = rules
      .flatMap((rule) => rule.headers)
      .find((header) => header.key === 'Content-Security-Policy')?.value;

    expect(csp, 'Content-Security-Policy header is missing').toBeDefined();
    const parsed = directives(csp ?? '');
    const scriptSources = parsed.get('script-src') ?? [];
    const connectSources = parsed.get('connect-src') ?? [];
    const cloudflareSources = [...parsed.entries()].flatMap(([directive, sources]) =>
      sources
        .filter((source) => source.includes('cloudflare'))
        .map((source) => ({ directive, source })),
    );
    const broadNetworkSources = ['*', 'http:', 'https:', 'ws:', 'wss:'];

    expect(cloudflareSources).toEqual([
      { directive: 'script-src', source: 'https://static.cloudflareinsights.com' },
    ]);
    for (const broadSource of broadNetworkSources) {
      expect(scriptSources).not.toContain(broadSource);
      expect(connectSources).not.toContain(broadSource);
    }
    expect(scriptSources).not.toContain("'unsafe-eval'");
    expect(parsed.has('script-src-elem')).toBe(false);
    expect(parsed.has('upgrade-insecure-requests')).toBe(true);
  });
});
