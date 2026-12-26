import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveTool } from '../../src/tools/registry';

const repoRoot = join(__dirname, '..', '..', '..');

function jsonBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) => match[1]);
}

describe('documentation examples', () => {
  it('every tools/call example in docs/inspector-test-examples.md passes tool validation', () => {
    const blocks = jsonBlocks(readFileSync(join(repoRoot, 'docs', 'inspector-test-examples.md'), 'utf8').replace(/\r\n/g, '\n'));
    assert.ok(blocks.length >= 20);
    const covered = new Set<string>();
    for (const block of blocks) {
      const { name, arguments: args } = JSON.parse(block) as { name: string; arguments: Record<string, unknown> };
      const tool = resolveTool(name);
      assert.ok(tool, `unknown tool ${name}`);
      covered.add(tool.name);
      if (typeof args.cursor === 'string' && args.cursor.includes('<paste')) continue;
      const result = tool.inputSchema.safeParse(args);
      assert.ok(result.success, `${name} example is invalid: ${JSON.stringify(result.error?.issues)}`);
    }
    assert.ok(covered.size >= 20, `examples cover ${covered.size} tools`);
  });

  it('MCP registry files describe this exact package', () => {
    const read = (name: string) => JSON.parse(readFileSync(join(repoRoot, name), 'utf8'));
    const [pkg, server] = [read('package.json'), read('server.json')];
    // The registry checks mcpName in the published package, and never accepts the same version twice.
    assert.equal(server.name, pkg.mcpName);
    assert.equal(server.version, pkg.version);
    assert.deepEqual(server.packages.map((p: { identifier: string; version: string }) => [p.identifier, p.version]), [[pkg.name, pkg.version]]);
    assert.ok(server.description.length <= 100, 'the registry allows 100 characters');
  });

  it('README examples use tool names that exist', () => {
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    for (const [, name] of readme.matchAll(/`((?:nasa|jpl)_[a-z_]+)`/g)) {
      assert.ok(resolveTool(name), `README mentions unknown tool ${name}`);
    }
  });
});
