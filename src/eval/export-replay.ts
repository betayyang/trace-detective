import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT = process.cwd();
const WEB_DIR = path.join(ROOT, 'src', 'web');
const REPLAY_SRC = path.join(ROOT, 'docs', 'replay-data.json');
const OUT_DIR = path.join(ROOT, 'dist-replay');

async function main(): Promise<void> {
  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const files = await fs.readdir(WEB_DIR);
  for (const f of files) {
    await fs.copyFile(path.join(WEB_DIR, f), path.join(OUT_DIR, f));
  }

  try {
    await fs.copyFile(REPLAY_SRC, path.join(OUT_DIR, 'replay-data.json'));
    console.log('✅ Bundled static replay site into dist-replay/ (ready for Cloudflare Pages or GitHub Pages)');
  } catch {
    console.warn('⚠️ docs/replay-data.json not found yet — copied UI shell only. Run "npm run replay:matrix" first to include recorded runs.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
