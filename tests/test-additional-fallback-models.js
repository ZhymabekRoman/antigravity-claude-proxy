import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { config } from '../src/config.js';
import {
    hasAnyLastResort, hasLastResortFallback, sendLastResortChain, streamLastResortChain
} from '../src/providers/copilot-fallback.js';

const model = 'glm-5.3-flash';
const received = [];
const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    received.push(payload);
    if (payload.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ type: 'message_start', message: { model } })}\n\n`);
    } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ model }));
    }
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');

try {
    config.copilotFallback = { enabled: false };
    config.strataFallback = { enabled: false };
    config.upstreams = { glm: { baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKey: 'test' } };
    config.additionalFallbackModels = [{ upstream: 'glm', model }];
    const exhausted = new Error('429 RESOURCE_EXHAUSTED');
    const request = { model: 'gemini-4-hydrogen-medium', messages: [{ role: 'user', content: 'Hello' }] };

    assert.equal(hasAnyLastResort(), true);
    assert.equal(hasLastResortFallback(request, exhausted), true);
    assert.equal(hasLastResortFallback(request, new Error('invalid_request_error')), false);
    assert.equal((await sendLastResortChain(request, exhausted)).model, model);
    const events = [];
    for await (const event of streamLastResortChain(request, exhausted)) events.push(event);
    assert.equal(events[0]?.message?.model, model);
    assert.deepEqual(received.map(({ model, stream }) => ({ model, stream })), [
        { model, stream: false }, { model, stream: true }
    ]);
    config.upstreams.glm.enabled = false;
    assert.equal(hasAnyLastResort(), false);
    console.log('Additional fallback eligibility and both response modes passed.');
} finally {
    upstream.close();
}
