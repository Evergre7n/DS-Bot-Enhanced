import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

const read = cap => ({
  name: 'read',
  description: 'Read a UTF-8 text file and return line-numbered content.',
  parameters: {
    type: 'object', required: ['file_path'],
    properties: {
      file_path: { type: 'string', description: 'Path to read, resolved by the filesystem backend.' },
      offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
      limit: { type: 'number', description: `Maximum number of lines to return. Defaults to ${cap}.` },
    },
  },
})
const list = (tool, compactDescriptions = true) => {
  const mcp = new LoopbackMcp(() => [tool], assert.fail, undefined, { compactDescriptions })
  return mcp.answer({ id: 1, method: 'tools/list' }).result.tools[0]
}

test('native read keeps its configured line cap and offset guidance in the compact catalogue', () => {
  for (const cap of [2000, 17]) {
    const tool = read(cap)
    const snapshot = structuredClone(tool)
    const entry = list(tool)
    assert.ok(entry.description.includes(`Integer limit 1-${cap} (default ${cap})`))
    assert.match(entry.description, /next 1-based offset/)
    assert.deepEqual(entry.inputSchema, {
      type: 'object', required: ['file_path'],
      properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
    })
    assert.deepEqual(list(tool, false), { name: 'read', description: tool.description, inputSchema: tool.parameters })
    assert.deepEqual(tool, snapshot)
  }
})

test('other tools and unknown read schemas retain their own descriptions', () => {
  const different = read(2000)
  different.parameters.properties.limit.maximum = 4096
  for (const tool of [different, read(0), read('unknown'), { ...read(7), name: 'mcp__other__read' },
    { ...read(7), description: 'Read records.' }, { name: 'read', description: 'Read bytes.' }]) {
    assert.equal(list(tool).description, tool.description)
  }
})
