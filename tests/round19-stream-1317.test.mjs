import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoader } from '../src/llm.mjs'
import { runCodingPrompt } from '../src/ws-bridge.mjs'
const enc = new TextEncoder()
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const anchor = setInterval(() => {}, 1000)
const scratch = mkdtempSync(join(tmpdir(), 'vibex-r19-stream-'))
test.after(() => { clearInterval(anchor); rmSync(scratch, { recursive: true, force: true }) })

async function gateway(chunks) {
  const load = createLoader({ directory: scratch, idleTimeoutMs: 5000, fetchImpl: async () => new Response(new ReadableStream({ start(c) { for (const s of chunks) c.enqueue(enc.encode(s)); c.close() } }), { headers: { 'content-type': 'text/event-stream' } }) })
  const auth = await load(async () => ({ key: 'fixture-api-key' }))
  return auth.fetch('https://fixture.invalid/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'fixture', stream: true }) })
}
test('R19 DONE prefix at chunk boundary is not a complete DONE line', async () => {
  const r = await gateway(['data: [DONE]', 'X\n\ndata: {"choices":[{"delta":{"content":"AFTER-PREFIX"}}]}\n\ndata: [DONE]\n\n'])
  const text = await r.text()
  assert.match(text, /AFTER-PREFIX/)
  assert.match(text, /\[DONE\]X/)
})
test('R19 unterminated DONE line at actual EOF still completes normally', async () => {
  const r = await gateway(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]'])
  const text = await r.text()
  assert.match(text, /ok/)
  assert.doesNotMatch(text, /truncated/)
})
test('R19 truncated error frame is line-anchored after partial data line', async () => {
  const r = await gateway(['data: {"choices":[{"delta":{"content":"half', 'written answer'])
  const text = await r.text()
  assert.match(text, /(?:^|[\r\n])data: \{"error":/)
  assert.match(text, /vibex_gateway_truncated/)
})
test('R19 truncated error frame is not swallowed by partial comment line', async () => {
  const r = await gateway(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n: keepalive-partial'])
  const text = await r.text()
  assert.match(text, /(?:^|[\r\n])data: \{"error":/)
  assert.match(text, /vibex_gateway_truncated/)
})

class DelayedBlob extends Blob {
  async text() { await wait(30); return super.text() }
}
class BlobWs {
  constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.() }, 0) }
  emit(frame, delayed = false) {
    const text = JSON.stringify(frame)
    this.onmessage?.({ data: delayed ? new DelayedBlob([text]) : text })
  }
  send(raw) {
    const f = JSON.parse(raw)
    if (f.type === 'init_root') this.emit({ type: 'ready' })
    if (f.type === 'new_session') this.emit({ type: 'session_info' })
    if (f.type === 'prompt') {
      this.emit({ type: 'claude_event', event: { type: 'stream_event', event: { type: 'message_start' } } }, true)
      this.emit({ type: 'claude_event', event: { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } } })
      this.emit({ type: 'claude_event', event: { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ordered-output' } } } })
      this.emit({ type: 'claude_event', event: { type: 'result', is_error: false, usage: null } })
    }
  }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
}
test('R19 asynchronous Blob decode preserves WS frame arrival order', async () => {
  const result = await runCodingPrompt({ token: 'fixture-token', meta: { app_id: 'r19-blob', host_ip: 'fixture-host', host_ports: {} }, text: 'question', WebSocketImpl: BlobWs, timeoutMs: 1000, reuse: false })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'ordered-output')
})
