import {readdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
let count = 0;
async function checkFolder(folder) {
  for (const item of await readdir(folder, {withFileTypes: true})) {
    const file = path.join(folder, item.name);
    if (item.isDirectory()) await checkFolder(file);
    else if (/\.(?:mjs|cjs|js)$/.test(item.name)) {
      const result = spawnSync(process.execPath, ['--check', file], {encoding: 'utf8', windowsHide: true});
      if (result.status !== 0) throw new Error(path.relative(root, file) + '\n' + (result.stderr || result.error || 'Syntax check failed'));
      count++;
    }
  }
}
for (const folder of ['plugins', 'scripts', 'tests']) await checkFolder(path.join(root, folder));
console.log('Syntax checked ' + count + ' JavaScript files.');
