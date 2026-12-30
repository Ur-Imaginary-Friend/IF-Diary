import { KEY, uid, budget, ranges, describe, owned, expand } from './book.js';
import { inject, messages, writer } from './prompts.js';
import { t } from './i18n.js';

export const context = () => globalThis.SillyTavern.getContext();
export const ownerOf = (c) =>
    c.chatId
        ? String(
              c.chatMetadata.integrity ||
                  JSON.stringify([c.groupId, c.characters[c.characterId]?.avatar, c.chatId]),
          )
        : '';
export function guard(owner) {
    const c = context();
    if (!owner || ownerOf(c) !== owner) throw Error(t('error.switchedChat'));
    return c;
}

export function settings(c) {
    const s = (c.extensionSettings[KEY] ??= {
        profile: '',
        input: 100000,
        output: 30000,
        auto: true,
        language: 'en',
    });
    if (!s.language) s.language = 'en';
    // 12000 was the default until 0.3.2. Raise it once; a later choice of 12000 stays.
    if (!s.sizeRaised) {
        if (s.output === 12000) s.output = 30000;
        s.sizeRaised = true;
    }
    return s;
}
export function profiles(c) {
    try {
        return c.ConnectionManagerRequestService.getSupportedProfiles();
    } catch {
        return [];
    }
}
export function profileInfo(c, config) {
    const profile = profiles(c).find((p) => p.id === config.profile);
    const api = c.CONNECT_API_MAP?.[profile?.api]?.selected;
    const preset = profile?.preset && c.getPresetManager?.(api)?.getCompletionPresetByName?.(profile.preset);
    const capacity = Number(preset?.openai_max_context || preset?.max_context || 0);
    return { profile, api, capacity, available: budget(config.input, config.output, capacity) };
}

export async function count(c, text, profile) {
    if (!text) return 0;
    const api = c.CONNECT_API_MAP?.[profile?.api]?.selected;
    if (api === 'openai' && profile.model) {
        const model = /claude/i.test(profile.model) ? 'claude' : profile.model;
        try {
            const r = await fetch('/api/tokenizers/openai/count?model=' + encodeURIComponent(model), {
                method: 'POST',
                headers: c.getRequestHeaders(),
                body: JSON.stringify([{ role: 'user', content: text }]),
            });
            if (r.ok) {
                const tokens = Number((await r.json()).token_count);
                if (tokens > 0) return tokens;
            }
        } catch {
            /* The host tokenizer below is the fallback for other providers. */
        }
    }
    const n = await c.getTokenCountAsync(text, 0);
    if (!Number.isFinite(n) || n <= 0)
        throw Error(t('error.tokenCount'));
    return Math.ceil(n);
}

export async function compose(templates, book, source, config) {
    const c = guard(book.owner);
    const info = profileInfo(c, config);
    const card = c.getCharacterCardFields();
    const scan = messages(c, expand(source.ranges)).reverse();
    const wi = await c.getWorldInfoPrompt(scan, info.available || config.input, true, {
        personaDescription: card.persona,
        characterDescription: card.description,
        characterPersonality: card.personality,
        characterDepthPrompt: card.charDepthPrompt,
        scenario: card.scenario,
        creatorNotes: card.creatorNotes,
        trigger: 'normal',
    });
    guard(book.owner);
    const world = [
        card.scenario,
        wi.worldInfoBefore,
        wi.worldInfoAfter,
        ...(wi.worldInfoDepth || []).flatMap((e) => e.entries || []),
    ]
        .filter(Boolean)
        .join('\n');
    const { prompt, content } = writer(templates, c, book, source, card, world, config.output);
    const [total, portion] = await Promise.all([
        count(c, prompt, info.profile),
        count(c, content, info.profile),
    ]);
    guard(book.owner);
    return { ...info, prompt, total, portion };
}

// How a raw reply ended: provider error, stop reason, and whether it reached its end.
export function ending(raw) {
    const events = [];
    const parse = (json) => {
        try {
            events.push(JSON.parse(json));
        } catch {
            /* Comments, [DONE] and HTML error pages are not events. */
        }
    };
    const whole = /^\s*\{/.test(raw);
    if (whole) parse(raw);
    else for (const line of raw.split(/\r?\n/)) if (line.startsWith('data:')) parse(line.slice(5));
    let error, stop, tokens;
    for (const e of events) {
        if (e?.error) error ??= e.error.message || (typeof e.error === 'string' ? e.error : JSON.stringify(e.error));
        stop =
            e?.choices?.[0]?.finish_reason ??
            e?.candidates?.[0]?.finishReason ??
            e?.delta?.stop_reason ??
            e?.delta?.finish_reason ??
            e?.finishReason ??
            e?.stop_reason ??
            e?.stop_type ??
            stop;
        tokens = e?.usage?.completion_tokens ?? e?.usageMetadata?.candidatesTokenCount ?? tokens;
    }
    return {
        error,
        stop,
        tokens,
        data: whole ? events[0] : undefined,
        ended:
            whole ||
            !!stop ||
            /^data:\s*\[DONE\]/m.test(raw) ||
            events.some((e) => e?.stop === true || e?.type === 'message_stop'),
    };
}

// SillyTavern's stream helper drops the stop reason and upstream errors. Read them
// from a copy of our own reply, recognised by its abort signal.
function tap(signal) {
    const original = globalThis.fetch;
    let raw = '';
    const wrapped = async (...args) => {
        const response = await original(...args);
        if (args[1]?.signal === signal) raw = response.clone().text().catch(() => '');
        return response;
    };
    globalThis.fetch = wrapped;
    return {
        release() {
            // If another extension wrapped fetch meanwhile, ours stays as a plain pass-through.
            if (globalThis.fetch === wrapped) globalThis.fetch = original;
        },
        // [DONE] can arrive on a connection that the provider keeps open.
        end: async () => ending(await Promise.race([raw, new Promise((r) => setTimeout(r, 2000, ''))])),
    };
}

function explain(message) {
    if (/\b(504|524)\b|timed? ?out/i.test(message)) return t('error.timedOut');
    if (/network error|failed to fetch/i.test(message)) return t('error.connectionLost');
    return message;
}

// Streamed, because a gateway closes a connection that stays silent for about two minutes.
// SillyTavern before 1.20 never ends the reply when the provider drops it, so silence has a limit.
export async function generate(book, prepared, output, signal, onText = () => {}, silence = 300000) {
    const c = guard(book.owner);
    const { profile, api, total, available, prompt } = prepared;
    if (!profile || !profiles(c).some((p) => p.id === profile.id))
        throw Error(t('error.profileActive'));
    if (total > available) throw Error(t('error.inputBudget'));
    const request = new AbortController(),
        stop = () => request.abort();
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    const reply = tap(request.signal);
    let text = '',
        timer = setTimeout(stop, silence);
    try {
        const stream = await c.ConnectionManagerRequestService.sendRequest(profile.id, prompt, output, {
            stream: true,
            extractData: false,
            includePreset: true,
            signal: request.signal,
        });
        for await (const part of stream()) {
            clearTimeout(timer);
            timer = setTimeout(stop, silence);
            if (!text && part.text) onText();
            text = part.text;
        }
    } catch (e) {
        if (signal.aborted) throw e;
        if (request.signal.aborted) throw Error(t('error.timedOut'));
        const { error } = await reply.end();
        throw Error(explain(error || e.cause?.message || e.message));
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        reply.release();
    }
    if (signal.aborted) throw Error(t('error.writeCancelled'));
    const { error, stop: reason, tokens, ended, data } = await reply.end();
    guard(book.owner);
    if (error) throw Error(explain(error));
    if (/length|limit|max[_ ]?(tokens|length)|content_filter|safety/i.test(reason) || Number(tokens) >= output)
        throw Error(t('error.responseLimit'));
    if (!ended) throw Error(t('error.connectionLost'));
    // Some providers ignore the stream option and send one plain reply.
    text = (text || (data && c.extractMessageFromData(data, api)) || '').trim();
    if (!text) throw Error(t('error.emptyModel'));
    return text;
}

async function readSaved(c) {
    const group = !!c.groupId;
    const char = c.characters[c.characterId];
    const res = await fetch(group ? '/api/chats/group/get' : '/api/chats/get', {
        method: 'POST',
        cache: 'no-store',
        headers: c.getRequestHeaders(),
        body: JSON.stringify(
            group ? { id: c.chatId } : { file_name: c.chatId, avatar_url: char.avatar, ch_name: char.name },
        ),
    });
    if (!res.ok) throw Error(t('error.checkSaved'));
    return res.json();
}

function paintVisibility(i, m) {
    document.querySelector('#chat .mes[mesid="' + i + '"]')?.setAttribute('is_system', String(!!m.is_system));
}

// The host can swallow save errors. Verify the unique revision and changed flags
// against the saved chat before accepting this transition.
export async function commit(book, { hide = [], reveal = [] } = {}) {
    const c = guard(book.owner),
        prior = c.chatMetadata[KEY];
    const saved = { ...book, revision: uid() };
    const changes = [];
    const set = (index, hidden) => {
        const m = c.chat[index];
        if (!m || (hidden ? m.is_system : !m.extra?.[KEY]?.hidden)) return;
        const extra = { ...m.extra };
        if (hidden) extra[KEY] = { hidden: true };
        else delete extra[KEY];
        changes.push({ index, m, extra: m.extra, old: m.is_system, hidden });
        m.extra = extra;
        m.is_system = hidden;
        paintVisibility(index, m);
    };
    reveal.forEach((i) => set(i, false));
    hide.forEach((i) => set(i, true));
    c.chatMetadata[KEY] = saved;
    try {
        await c.saveChat();
        guard(book.owner);
        const data = await readSaved(c);
        guard(book.owner);
        if (
            data[0]?.chat_metadata?.[KEY]?.revision !== saved.revision ||
            changes.some(
                ({ index, hidden }) =>
                    !data[index + 1] ||
                    !!data[index + 1].is_system !== hidden ||
                    !!data[index + 1].extra?.[KEY]?.hidden !== hidden,
            )
        ) {
            throw Error(t('error.verifySaved'));
        }
        if (changes.length) c.swipe?.refresh?.();
        return saved;
    } catch (err) {
        if (ownerOf(context()) === book.owner && c.chatMetadata[KEY]?.revision === saved.revision) {
            if (prior) c.chatMetadata[KEY] = prior;
            else delete c.chatMetadata[KEY];
            for (const { index, m, old, extra } of changes) {
                m.is_system = old;
                m.extra = extra;
                paintVisibility(index, m);
            }
        }
        throw err;
    }
}

export function historyIndex(collection, chat) {
    const items = collection?.getCollection?.() ?? [];
    const pre = [];
    let found = false;
    for (const item of items) {
        if (!item) continue;
        if (
            item.identifier === 'chatHistory' ||
            item.identifier === 'newMainChat' ||
            /^chatHistory-\d+/.test(item.identifier)
        ) {
            found = true;
            break;
        }
        const list = item.getChat ? item.getChat() : [item];
        for (const msg of list) {
            if (msg && (msg.content || msg.tool_calls)) pre.push(msg.role || 'system');
        }
    }
    if (!found) return -1;
    if (!Array.isArray(chat)) return pre.length;
    let ci = 0;
    for (let pi = 0; pi < pre.length; ) {
        if (pre[pi] === 'system') {
            let run = 0;
            while (pi < pre.length && pre[pi] === 'system') {
                run++;
                pi++;
            }
            let actual = 0;
            while (actual < run && ci + actual < chat.length && chat[ci + actual]?.role === 'system') {
                actual++;
            }
            ci += actual;
        } else {
            if (ci < chat.length) ci++;
            pi++;
        }
    }
    return ci;
}

// Reserve space through SillyTavern's extension prompt. Move that exact block
// to the boundary identified by Prompt Manager, including squashed system prompts.
export function relocate(chat, index, start, end, body) {
    const at = chat.findIndex(
        (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes(start),
    );
    if (at < 0 || index < 0 || index > chat.length) return false;
    const raw = chat[at].content;
    const lo = raw.indexOf(start),
        hi = raw.indexOf(end, lo);
    if (hi < lo) return false;
    const remaining = (raw.slice(0, lo) + raw.slice(hi + end.length)).trim();
    if (remaining) chat[at] = { ...chat[at], content: remaining };
    else {
        chat.splice(at, 1);
        if (at < index) index--;
    }
    chat.splice(index, 0, { role: 'system', content: body });
    return true;
}

export function installInjection(templates, getBook, openAI, notify) {
    const c = context(),
        events = c.eventTypes;
    const id = uid().slice(0, 8);
    const first = '<if-diary-' + id + '>',
        last = '</if-diary-' + id + '>';
    let value = '',
        currentOwner = '',
        verified = false,
        pendingText = '';
    function sync() {
        const ctx = context(),
            book = getBook();
        const owner = ownerOf(ctx);
        const body = owner && book?.owner === owner && book.enabled ? inject(templates, ctx, book) : '';
        if (body !== value || owner !== currentOwner) verified = false;
        currentOwner = owner;
        value = body;
        // Avoid macro execution while ST measures the extension prompt.
        ctx.setExtensionPrompt(
            KEY,
            body ? first + '\n' + body.replaceAll('{{', '{\u200b{') + '\n' + last : '',
            0,
            0,
            false,
        );
    }
    function fail(dry) {
        verified = false;
        if (!dry && owned(context().chat).length)
            notify(t('notify.verifyInsertionPreset'), true);
    }
    c.eventSource.on(events.CHAT_COMPLETION_PROMPT_READY, (data) => {
        if (!value || currentOwner !== ownerOf(context()) || !Array.isArray(data.chat)) return;
        const i = historyIndex(openAI.promptManager?.messages, data.chat);
        verified = relocate(data.chat, i, first, last, value);
        if (!verified) fail(data.dryRun);
    });
    c.eventSource.on(events.GENERATE_BEFORE_COMBINE_PROMPTS, (data) => {
        pendingText = data.finalMesSend?.map((e) => e.extensionPrompts.join('') + e.message).join('') || '';
    });
    c.eventSource.on(events.GENERATE_AFTER_COMBINE_PROMPTS, (data) => {
        if (!value || currentOwner !== ownerOf(context()) || context().mainApi === 'openai') return;
        const text = data.prompt;
        if (typeof text !== 'string') return;
        const lo = text.indexOf(first),
            hi = text.indexOf(last, lo);
        if (lo < 0 || hi < lo || !pendingText) return fail(data.dryRun);
        const norm = (s) => s.replace(/\r/g, '');
        const clean = norm(text.slice(0, lo) + text.slice(hi + last.length));
        const target = norm(pendingText);
        let i = clean.lastIndexOf(target);
        if (i < 0) i = clean.lastIndexOf(target.replace(/\n{2,}/g, '\n'));
        if (i < 0) return fail(data.dryRun);
        data.prompt = clean.slice(0, i) + '\n' + value + '\n' + clean.slice(i);
        verified = true;
    });
    c.eventSource.on(events.GENERATION_STARTED, sync);
    return {
        sync,
        // ST's own composer lock. GENERATION_STARTED also fires for slash commands, with no ENDED after it.
        get busy() {
            return (
                document.body.dataset.generating === 'true' ||
                (!!context().streamingProcessor && !context().streamingProcessor.isFinished)
            );
        },
        async verify() {
            sync();
            if (!value || this.busy) return false;
            const ctx = guard(currentOwner);
            verified = false;
            // Dry run only. This never requests a model response.
            await ctx.generate('normal', {}, true);
            return verified && ownerOf(context()) === currentOwner;
        },
    };
}
export const caption = (indices) => describe(ranges(indices));
