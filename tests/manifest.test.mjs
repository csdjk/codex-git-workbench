import test from 'node:test';
import assert from 'node:assert/strict';
import {access, readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const readJSON = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));

test('marketplace entries resolve to complete distributable plugins with matching versions', async () => {
  const pkg = await readJSON('package.json');
  const marketplace = await readJSON('.agents/plugins/marketplace.json');
  assert.match(marketplace.name, /^[a-z0-9][a-z0-9-]*$/);
  assert.ok(marketplace.plugins.length > 0);
  assert.equal(new Set(marketplace.plugins.map(plugin => plugin.name)).size, marketplace.plugins.length);
  for (const entry of marketplace.plugins) {
    assert.equal(entry.source.source, 'local');
    const folder = path.resolve(root, entry.source.path);
    assert.ok(folder.startsWith(root), 'Plugin source must remain inside this repository');
    const plugin = JSON.parse(await readFile(path.join(folder, '.codex-plugin/plugin.json'), 'utf8'));
    assert.equal(entry.name, plugin.name);
    assert.equal(plugin.version, pkg.version);
    assert.ok(plugin.description);
    const mcp = JSON.parse(await readFile(path.join(folder, plugin.mcpServers), 'utf8'));
    for (const server of Object.values(mcp.mcpServers)) {
      assert.equal(server.command, 'node');
      assert.ok(server.args.length > 0);
      const serverRoot = path.resolve(folder, server.cwd || '.');
      await access(path.resolve(serverRoot, server.args[0]));
    }
    await Promise.all(['panel/widget.js', 'panel/context.mjs', 'git.mjs', 'ui/index.html', 'ui/style.css', 'ui/view.js', 'skills/git-workbench/SKILL.md']
      .map(file => access(path.join(folder, file))));
  }
});
