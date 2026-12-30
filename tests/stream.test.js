import test from 'node:test';
import assert from 'node:assert/strict';
import { ending, generate } from '../src/st.js';

const sse = (...events) => events.map((e) => 'data: ' + (typeof e === 'string' ? e : JSON.stringify(e)) + '\n\n').join('');
const chunk = (content, finish_reason = null) => ({ choices: [{ delta: { content }, finish_reason }] });

// Like SillyTavern's helper: it yields text only and hides provider errors.
async function write(body, { status = 200, text = 'Book', output = 100 } = {}) {
    const native = globalThis.fetch,
        prevST = globalThis.SillyTavern;
    const signal = new AbortController().signal;
    let sent;
    const ctx = {
        chatId: 'chat',
        chatMetadata: { integrity: 'owner' },
        extractMessageFromData: (d) => d.choices[0].message.content,
        ConnectionManagerRequestService: {
            getSupportedProfiles: () => [{ id: 'p' }],
            async sendRequest(_id, _prompt, _max, options) {
                sent = options;
                await fetch('/other', {});
                const r = await fetch('/generate', { signal: options.signal });
                if (!r.ok) throw Error('API request failed', { cause: Error('Got response status ' + r.status) });
                return async function* () {
                    if (text) yield { text };
                };
            },
        },
    };
    const stub = async (url) => (url === '/other' ? new Response(sse(chunk('x', 'length'))) : new Response(body, { status }));
    globalThis.fetch = stub;
    globalThis.SillyTavern = { getContext: () => ctx };
    try {
        let started = 0;
        const prepared = { profile: { id: 'p' }, api: 'openai', total: 1, available: 2, prompt: 'x' };
        const result = await generate({ owner: 'owner' }, prepared, output, signal, () => started++);
        assert.equal(sent.stream, true);
        return { result, started };
    } finally {
        assert.equal(globalThis.fetch, stub, 'fetch is restored');
        globalThis.fetch = native;
        globalThis.SillyTavern = prevST;
    }
}

test('a finished stream becomes the draft', async () => {
    assert.deepEqual(await write(sse(chunk('Book'), chunk('', 'stop'), '[DONE]')), { result: 'Book', started: 1 });
});
test('a cut-off or dropped stream is never accepted as a book', async () => {
    await assert.rejects(write(sse(chunk('Bo'), chunk('', 'length'), '[DONE]')), /hit the limit/);
    await assert.rejects(write(sse(chunk('Bo'))), /connection closed/);
    await assert.rejects(
        write(sse({ ...chunk('Bo', 'stop'), usage: { completion_tokens: 100 } }, '[DONE]')),
        /hit the limit/,
    );
});
test('provider errors are shown, and time limits are explained', async () => {
    await assert.rejects(write(sse(chunk('Bo'), { error: { message: 'No credit' } })), /^Error: No credit$/);
    await assert.rejects(write('{"error":{"message":"Bad model"}}', { status: 502 }), /^Error: Bad model$/);
    await assert.rejects(write('{"error":{"message":"Upstream (error code: 524)"}}', { status: 502 }), /took too long/);
    await assert.rejects(write('<html>', { status: 524 }), /took too long/);
});
test('a reply that goes silent is stopped instead of waiting forever', async () => {
    const prevST = globalThis.SillyTavern;
    globalThis.SillyTavern = {
        getContext: () => ({
            chatId: 'chat',
            chatMetadata: { integrity: 'owner' },
            ConnectionManagerRequestService: {
                getSupportedProfiles: () => [{ id: 'p' }],
                sendRequest: async (_id, _prompt, _max, { signal }) =>
                    async function* () {
                        yield { text: 'Bo' };
                        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
                    },
            },
        }),
    };
    const run = (signal, silence) =>
        generate(
            { owner: 'owner' },
            { profile: { id: 'p' }, total: 1, available: 2, prompt: 'x' },
            100,
            signal,
            undefined,
            silence,
        );
    try {
        await assert.rejects(run(new AbortController().signal, 20), /took too long/);
        const user = new AbortController();
        setTimeout(() => user.abort(), 20);
        await assert.rejects(run(user.signal, 5000), { name: 'AbortError' });
    } finally {
        globalThis.SillyTavern = prevST;
    }
});
test('a provider that ignores streaming still works', async () => {
    const plain = JSON.stringify({ choices: [{ message: { content: 'Plain' }, finish_reason: 'stop' }] });
    assert.equal((await write(plain, { text: '' })).result, 'Plain');
});
test('other providers report their ending', () => {
    assert.equal(ending(sse({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } })).stop, 'max_tokens');
    assert.equal(ending(sse({ candidates: [{ finishReason: 'MAX_TOKENS' }] })).stop, 'MAX_TOKENS');
    assert.equal(ending(sse({ type: 'message_stop' })).ended, true);
    assert.equal(ending(sse(chunk('x'))).ended, false);
});
