import { detectHost } from 'vite-hub'

// Local builds and CI run on Node with SQLite. A Cloudflare build (Workers Builds sets WORKERS_CI, `vitehub deploy
// --host cloudflare` sets VITEHUB_HOST) targets D1 and KV, and `pnpm run deploy` applies D1 migrations and uploads the
// Worker.
const host = detectHost() ?? 'node'

export default defineNuxtConfig({
  modules: ['vite-hub/nuxt', 'vite-hub/docs/nuxt'],
  docs: {
    site: {
      name: 'skillrc',
      url: 'https://skillrc.loadsheet.dev',
      description: 'Write coding agents\' config files and sync skills, hooks and MCP servers into every agent from git, npm and local folders.',
    },
    // The header links beside the logo. ViteHub Docs names the first one "Docs" and the rest by their labels.
    start: {
      section: 'guide',
      links: [
        { label: 'Guide', to: '/guide' },
        { label: 'API', to: '/reference/api' },
      ],
    },
    github: { repo: 'words-with-agents/skillrc', dir: 'docs/content' },
    socials: [
      { label: 'skillrc on npmx', icon: 'i-lucide-package', to: 'https://npmx.dev/package/skillrc' },
      { label: '@_onmax on X', icon: 'i-simple-icons-x', to: 'https://x.com/_onmax' },
    ],
    seoAudit: 'error',
    // The install tabs' order and logos.
    parser: 'parser.ts',
  },
  vitehub: {
    name: 'skillrc-docs',
    database: host === 'cloudflare'
      ? { driver: 'cloudflare', databaseName: 'skillrc-docs', databaseId: process.env.SKILLRC_DOCS_D1_ID, migrateOnDeploy: true }
      : true,
    kv: host === 'cloudflare'
      ? { driver: 'cloudflare', namespaceName: 'skillrc-docs', namespaceId: process.env.SKILLRC_DOCS_KV_ID }
      : true,
    console: true,
  },
  nitro: {
    cloudflare: {
      wrangler: {
        routes: [{ pattern: 'skillrc.loadsheet.dev', custom_domain: true }],
        workers_dev: false,
      },
    },
  },
  fonts: {
    // The ViteHub theme names Geist only in --font-sans and --font-mono, which @nuxt/fonts 1.x doesn't scan.
    families: ['Geist', 'Geist Mono'].map(name => ({
      name,
      provider: 'google',
      weights: ['400 700'],
      styles: ['normal'],
      subsets: ['latin', 'latin-ext'],
      global: true,
    })),
  },
  compatibilityDate: '2026-11-01',
})
