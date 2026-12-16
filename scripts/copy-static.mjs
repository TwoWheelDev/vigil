// Copies non-TypeScript assets into dist/: renderer files, and the app icon
// (used as the window icon on Linux).
import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'dist/web/renderer'), { recursive: true });
for (const f of ['index.html', 'styles.css']) {
  cpSync(join(root, 'src/renderer', f), join(root, 'dist/web/renderer', f));
}
cpSync(join(root, 'build/icon.png'), join(root, 'dist/icon.png'));
