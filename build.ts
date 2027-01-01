import { $ } from "bun";
import { rm } from "node:fs/promises";

const ROOT = import.meta.dir;
const DIST = `${ROOT}/dist`;

const EXTERNALS = [
  "sinwan",
  "sinwan/reactivity",
  "sinwan/component",
  "sinwan/jsx-runtime",
  "sinwan/jsx-dev-runtime",
  "sinwan/renderer",
  "ot-json0",
] as const;

async function cleanDist(): Promise<void> {
  console.log("Cleaning dist/");
  await rm(DIST, { recursive: true, force: true });
}

async function emitDeclarations(): Promise<void> {
  console.log("Emitting type declarations");
  await $`bunx tsc -p tsconfig.build.json`.cwd(ROOT);
}

async function writeAgentPointers(): Promise<void> {
  console.log("Writing agent doc pointers");
  await $`bun run scripts/write-agent-pointers.ts`.cwd(ROOT);
}

async function assertPeerExternal(): Promise<void> {
  const index = await Bun.file(`${DIST}/index.js`).text();
  const files = await Array.fromAsync(new Bun.Glob("*.js").scan(DIST));
  const js = (
    await Promise.all(files.map((file) => Bun.file(`${DIST}/${file}`).text()))
  ).join("\n");
  if (js.includes("pendingEffects") || js.includes("/_chunks/")) {
    throw new Error(
      "sinway dist inlined the Sinwan runtime; signals will not share with the app",
    );
  }
  if (!js.includes('from "sinwan/') && !js.includes("from 'sinwan/")) {
    throw new Error("sinway dist is missing bare sinwan/* imports");
  }
  if (!js.includes("ot-json0")) {
    throw new Error("sinway dist is missing ot-json0 external import");
  }
  if (index.includes('from "ot-json0"')) {
    throw new Error(
      "sinway dist imports ot-json0 in index.js; an app without OT would load it",
    );
  }
}

async function buildBundle(): Promise<void> {
  console.log("Bundling with Bun.build");
  const result = await Bun.build({
    entrypoints: [`${ROOT}/src/index.ts`, `${ROOT}/src/ot.ts`],
    splitting: true,
    outdir: DIST,
    root: `${ROOT}/src`,
    target: "browser",
    sourcemap: "linked",
    external: [...EXTERNALS],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error("Bun.build failed");
  }
  await assertPeerExternal();
}

async function main(): Promise<void> {
  await cleanDist();
  await emitDeclarations();
  await writeAgentPointers();
  await buildBundle();
  console.log("Build complete -> dist/");
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
