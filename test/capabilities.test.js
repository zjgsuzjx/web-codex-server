import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilities, matchesCapability } from '../src/features/settings/components/capabilities.ts';

test('shared skills retain project membership and separate enablement states', () => {
  const skill = { name: 'draw', path: '/skills/draw', enabled: true };
  const items = capabilities('skills/list', [
    { cwd: '/a', skills: [skill] },
    { cwd: '/b', skills: [skill] },
    { cwd: '/c', skills: [{ ...skill, enabled: false }] },
  ]);
  assert.equal(items.length, 2);
  assert.ok(matchesCapability(items[0], '/b'));
  assert.ok(!matchesCapability(items[0], '/c'));
  assert.equal(items[1].active, false);
});

test('MCP discovery searches tool names and omits raw input schemas', () => {
  const [server] = capabilities('mcpServerStatus/list', [
    { name: 'files', tools: { find_file: { description: 'Search files', inputSchema: {} } } },
  ]);
  assert.ok(matchesCapability(server, ' FIND_FILE '));
  assert.deepEqual(server.tools, [{ name: 'find_file', description: 'Search files' }]);
});
