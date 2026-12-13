import { cp, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { detectHost } from 'vite-hub'

// Local builds and CI run on Node with SQLite. A Cloudflare build (Workers Builds sets WORKERS_CI, `vitehub deploy
// --host cloudflare` sets VITEHUB_HOST) targets D1 and KV, and `pnpm run deploy` applies D1 migrations and uploads the
// Worker.
const host = detectHost() ?? 'node'

const root = new URL('./', import.meta.url)
const repo = new URL('../', root)
const generated = new URL('.generated/public/', root)

// The brand files, from where the README shows them, so the site and the README can't drift apart.
const brand = ['logo.svg', 'favicon.svg']

export default defineNuxtConfig({
  modules: [
    'vite-hub/nuxt',
    'vite-hub/docs/nuxt',
    'vite-doctor/nuxt',
    async (_, nuxt) => {
      await rm(generated, { recursive: true, force: true })
      await mkdir(generated, { recursive: true })
      for (const file of brand)
        await cp(new URL(`.github/assets/${file}`, repo), new URL(file, generated))
      nuxt.options.nitro.publicAssets ??= []
      nuxt.options.nitro.publicAssets.push({ dir: fileURLToPath(generated), maxAge: 60 * 60 * 24 })
    },
  ],
  app: {
    head: {
      link: [{ rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' }],
    },
  },
  docs: {
    site: {
      name: 'skillrc',
      url: 'https://skillrc.wordswithagents.com',
      description: 'Write coding agents\' config files and sync skills, hooks and MCP servers into every agent from git, npm and local folders.',
      logo: { light: '/logo.svg' },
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
      ? { driver: 'cloudflare', databaseName: 'skillrc-docs', databaseId: 'e8e262ec-c862-4430-8c11-e99120c1f814', migrateOnDeploy: true }
      : true,
    kv: host === 'cloudflare'
      ? { driver: 'cloudflare', namespaceName: 'skillrc-docs', namespaceId: '4954ac3c9d6d4b14aaae904ec8510375' }
      : true,
    console: true,
  },
  nitro: {
    cloudflare: {
      wrangler: {
        routes: [
          { pattern: 'skillrc.wordswithagents.com', custom_domain: true },
          { pattern: 'skillrc.loadsheet.dev', custom_domain: true },
        ],
        workers_dev: false,
        // The public key of the ViteHub Console link of skillrc.loadsheet.dev (app c213a3b6), so the Console's signed
        // requests verify.
        vars: {
          VITEHUB_CONSOLE_KEY_CONSOLE_C213A3B6: 'do_iiCpY5rfGVcBp2cn0Vbh4RJkEw0DJ8Ci9M8a1QII',
        },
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
