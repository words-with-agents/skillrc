import { defineConfig, type UserConfig } from "vite-plus";

const config: UserConfig = defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The sync engine tests run real git against local repositories.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // On shared CI runners a test that races a timeout or a killed process can lose to a slow
    // machine now and then. A retry runs it again in a fresh temporary folder.
    retry: process.env.CI ? 2 : 0,
  },
  staged: {
    "*": "vp check --fix",
  },
  // docs/ is a Nuxt app with its own style, checked by its build and Vite Doctor.
  fmt: { ignorePatterns: ["**/dist/**", "docs/**"] },
  lint: {
    ignorePatterns: ["**/dist/**", "docs/**"],
    options: { typeAware: true, typeCheck: false },
    overrides: [
      {
        files: [
          "src/sync/sources.ts",
          "src/sync/sources/**",
          "src/sync/{files,plan,report,skill-record,skills,skills-fetch,state,teamurl,index}.ts",
        ],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
        },
      },
    ],
  },
});

export default config;
