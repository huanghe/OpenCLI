import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__ } from './reply.js';
import * as shared from './shared.js';
import * as thread from './thread.js';
import { __test__ as utilsTest } from './utils.js';
import { createPageMock as basePageMock } from '../test-utils.js';

function createPageMock(results, overrides) {
    const page = basePageMock(results, overrides);
    return { ...page, evaluateOnce: page.evaluate };
}

describe('twitter reply command', () => {
    it('uses the dedicated reply composer for text-only replies too', async () => {
        const cmd = getRegistry().get('twitter/reply');
        expect(cmd?.func).toBeTypeOf('function');
        const page = createPageMock([
            { ok: true },
            { ok: true },
            { ok: true, message: 'Reply posted successfully.' },
        ]);
        const result = await cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'text-only reply',
        });
        expect(page.goto).toHaveBeenCalledWith('https://x.com/compose/post?in_reply_to=2040254679301718161', { waitUntil: 'load', settleMs: 2500 });
        expect(page.wait).toHaveBeenCalledWith({ selector: expect.stringContaining('textarea[aria-label="Post your reply"]'), timeout: 15 });
        expect(result).toEqual([
            {
                status: 'success',
                message: 'Reply posted successfully.',
                text: 'text-only reply',
            },
        ]);
    });
    it('typed-fails when the reply never leaves the composer', async () => {
        const cmd = getRegistry().get('twitter/reply');
        const page = createPageMock([
            { ok: true },
            { ok: true },
            { ok: false, message: 'Reply button is disabled or not found.' },
        ]);

        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161',
            text: 'never sent',
        })).rejects.toMatchObject({
            name: 'CommandExecutionError',
            code: 'COMMAND_EXEC',
            exitCode: 1,
            message: 'Reply button is disabled or not found.',
            hint: expect.stringContaining('Nothing was posted'),
        });
    });

    it('reports an unconfirmed reply as unknown, without claiming nothing was posted', async () => {
        const cmd = getRegistry().get('twitter/reply');
        const page = createPageMock([
            { ok: true },
            { ok: true },
            { ok: false, unconfirmed: true, message: 'Reply submission did not complete before timeout.' },
        ]);

        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161',
            text: 'unconfirmed',
        })).rejects.toMatchObject({
            name: 'WriteOutcomeUnknownError',
            code: 'outcome_unknown',
            exitCode: 1,
            outcome: 'unknown',
            hint: expect.stringContaining('may already be live'),
        });
    });

    it('uploads a local image through the dedicated reply composer when --image is provided', async () => {
        const cmd = getRegistry().get('twitter/reply');
        expect(cmd?.func).toBeTypeOf('function');
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-twitter-reply-'));
        const imagePath = path.join(tempDir, 'qr.png');
        fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const setFileInput = vi.fn().mockResolvedValue(undefined);
        const page = createPageMock([
            { ok: true, previewCount: 1 },
            { ok: true },
            { ok: true },
            { ok: true, message: 'Reply posted successfully.' },
        ], {
            setFileInput,
        });
        const result = await cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'reply with image',
            image: imagePath,
        });
        expect(page.goto).toHaveBeenCalledWith('https://x.com/compose/post?in_reply_to=2040254679301718161', { waitUntil: 'load', settleMs: 2500 });
        expect(page.wait).toHaveBeenNthCalledWith(1, { selector: expect.stringContaining('textarea[aria-label="Post your reply"]'), timeout: 15 });
        expect(page.wait).toHaveBeenNthCalledWith(2, { selector: 'input[type="file"][data-testid="fileInput"]', timeout: 20 });
        expect(setFileInput).toHaveBeenCalledWith([imagePath], 'input[type="file"][data-testid="fileInput"]');
        expect(result).toEqual([
            {
                status: 'success',
                message: 'Reply posted successfully.',
                text: 'reply with image',
                image: imagePath,
            },
        ]);
    });
    it('downloads a remote image before uploading when --image-url is provided', async () => {
        const cmd = getRegistry().get('twitter/reply');
        expect(cmd?.func).toBeTypeOf('function');
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            headers: {
                get: vi.fn().mockReturnValue('image/png'),
            },
            arrayBuffer: vi.fn().mockResolvedValue(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]).buffer),
        });
        vi.stubGlobal('fetch', fetchMock);
        const setFileInput = vi.fn().mockResolvedValue(undefined);
        const page = createPageMock([
            { ok: true, previewCount: 1 },
            { ok: true },
            { ok: true },
            { ok: true, message: 'Reply posted successfully.' },
        ], {
            setFileInput,
        });
        const result = await cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'reply with remote image',
            'image-url': 'https://example.com/qr',
        });
        expect(fetchMock).toHaveBeenCalledWith('https://example.com/qr');
        expect(setFileInput).toHaveBeenCalledTimes(1);
        const uploadedPath = setFileInput.mock.calls[0][0][0];
        // Tmp dir is created by utils.downloadRemoteImage with the
        // 'opencli-twitter-' prefix; final extension comes from Content-Type.
        expect(uploadedPath).toMatch(/opencli-twitter-.*\/image\.png$/);
        // Per-call tmp dir is removed in the adapter's finally block, so the
        // downloaded file no longer exists once the command returns.
        expect(fs.existsSync(uploadedPath)).toBe(false);
        expect(result).toEqual([
            {
                status: 'success',
                message: 'Reply posted successfully.',
                text: 'reply with remote image',
                'image-url': 'https://example.com/qr',
            },
        ]);
        vi.unstubAllGlobals();
    });
    it('falls back to the target tweet page when the dedicated composer route does not expose a textarea', async () => {
        const cmd = getRegistry().get('twitter/reply');
        expect(cmd?.func).toBeTypeOf('function');
        const wait = vi.fn()
            .mockRejectedValueOnce(new Error('Selector not found: [data-testid="tweetTextarea_0"]'))
            .mockResolvedValue(undefined);
        const page = createPageMock([
            { ok: true }, // click target tweet page Reply button
            { ok: true }, // insert reply text
            { ok: true }, // click composer Reply button
            { ok: true, message: 'Reply posted successfully.' }, // submit completed
        ], { wait });

        const url = 'https://x.com/_kop6/status/2040254679301718161?s=20';
        const result = await cmd.func(page, { url, text: 'fallback reply' });

        expect(page.goto).toHaveBeenNthCalledWith(1, 'https://x.com/compose/post?in_reply_to=2040254679301718161', { waitUntil: 'load', settleMs: 2500 });
        expect(page.goto).toHaveBeenNthCalledWith(2, url, { waitUntil: 'load', settleMs: 2500 });
        expect(page.evaluate.mock.calls[0][0]).toContain('[data-testid="reply"]');
        expect(wait).toHaveBeenLastCalledWith({ selector: expect.stringContaining('textarea[aria-label="Post your reply"]'), timeout: 15 });
        expect(result).toEqual([{ status: 'success', message: 'Reply posted successfully.', text: 'fallback reply' }]);
    });
    const nativeReplyText = 'A reply with curly quotes ’ and an em dash —.';
    const targetId = '2040254679301718161';
    const targetUrl = `https://x.com/_kop6/status/${targetId}`;
    const nativeForm = '<form><textarea aria-label="Post your reply"></textarea><button type="button" disabled>Reply</button></form>';

    function nativeReplyPage({ fallback = false, blocked = false, toasts = 'Your post was sent.', permalink = true } = {}) {
        const cmd = getRegistry().get('twitter/reply');
        const unrelatedPost = '<article><a href="/other/status/123"><time>Now</time></a><button data-testid="reply">Reply</button></article>';
        const root = `<form><textarea aria-label="What's happening?"></textarea><button type="button">Post</button></form>`;
        const dom = new JSDOM(`<!doctype html><body>${unrelatedPost}${root}${fallback ? '' : `<div role="dialog">${nativeForm}</div>`}</body>`, {
            url: fallback ? targetUrl : `https://x.com/compose/post?in_reply_to=${targetId}`,
            runScripts: 'outside-only',
        });
        const { document } = dom.window;
        dom.window.HTMLElement.prototype.getClientRects = () => [{ width: 10, height: 10 }];
        const unrelatedClick = vi.fn();
        document.querySelector('[data-testid="reply"]').addEventListener('click', unrelatedClick);
        document.querySelector('form button').addEventListener('click', unrelatedClick);
        const sent = vi.fn();
        document.addEventListener('input', event => {
            if (event.target.matches('textarea[aria-label="Post your reply"]')) {
                event.target.form.querySelector('button').disabled = false;
            }
        });
        document.addEventListener('click', event => {
            if (event.target.textContent !== 'Reply' || !event.target.form?.querySelector('textarea[aria-label="Post your reply"]')) return;
            sent(event.target.form.querySelector('textarea').value);
            if (toasts !== null) {
                const link = permalink ? '<a href="/me/status/456">View</a>' : '';
                document.body.insertAdjacentHTML('beforeend', `<div role="status">${toasts}${link}</div>`);
            }
        });
        dom.window.setTimeout = (callback, delay) => {
            if (fallback && delay === 500 && !blocked && !document.querySelector('textarea[aria-label="Post your reply"]')) {
                document.body.insertAdjacentHTML('beforeend', nativeForm);
            }
            callback();
            return 0;
        };
        const wait = vi.fn(async ({ selector }) => {
            if (!document.querySelector(selector)) throw new Error('Selector not found');
        });
        const page = createPageMock([], { wait, evaluate: vi.fn(async script => dom.window.eval(script)) });
        return { run: () => cmd.func(page, { url: targetUrl, text: nativeReplyText }), sent, unrelatedClick, page };
    }

    it('submits native textarea text through its own form and reads the fresh status', async () => {
        const { run, sent, unrelatedClick, page } = nativeReplyPage();
        await expect(run()).resolves.toEqual([
            { status: 'success', message: 'Reply posted successfully.', text: nativeReplyText, url: 'https://x.com/me/status/456' },
        ]);
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(sent).toHaveBeenCalledExactlyOnceWith(nativeReplyText);
        expect(unrelatedClick).not.toHaveBeenCalled();
    });

    it('recognizes a fresh localized confirmation and never replays the submit click', async () => {
        const { run, sent, page } = nativeReplyPage({ toasts: '返信を送信しました' });
        const evaluateOnce = page.evaluateOnce;
        page.evaluateOnce = vi.fn(async script => {
            await evaluateOnce(script);
            throw new Error('Connection lost after clicking Reply');
        });
        await expect(run()).resolves.toMatchObject([{ status: 'success', url: 'https://x.com/me/status/456' }]);
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
        expect(sent).toHaveBeenCalledExactlyOnceWith(nativeReplyText);
    });

    it('returns a confirmed reply without waiting for an optional permalink', async () => {
        const who = vi.spyOn(shared, 'resolveLoggedInTwitterUser').mockRejectedValue(new Error('Readback unavailable'));
        try {
            const { run, sent } = nativeReplyPage({ permalink: false });
            await expect(run()).resolves.toEqual([
                { status: 'success', message: 'Reply posted successfully.', text: nativeReplyText },
            ]);
            expect(who).not.toHaveBeenCalled();
            expect(sent).toHaveBeenCalledExactlyOnceWith(nativeReplyText);
        } finally {
            who.mockRestore();
        }
    });

    it('recovers a reply permalink by checking the original post, author and text', async () => {
        const id = String(BigInt(Date.now() + 1000 - 1288834974657) << 22n);
        const reply = { id, in_reply_to: targetId, author: 'me', text: nativeReplyText, url: 'https://x.com/me/status/' + id };
        const who = vi.spyOn(shared, 'resolveLoggedInTwitterUser').mockResolvedValue({ screenName: 'me' });
        const read = vi.spyOn(thread, 'readTwitterThread').mockResolvedValue([
            { ...reply, author: 'someone-else' }, { ...reply, in_reply_to: 'another-parent' },
            { ...reply, text: 'different' }, { ...reply, id: '1' }, reply,
        ]);
        try {
            const { run, sent } = nativeReplyPage({ toasts: null });
            await expect(run()).resolves.toMatchObject([{ status: 'success', url: reply.url }]);
            expect(read).toHaveBeenCalledWith(expect.anything(), { 'tweet-id': targetId, limit: 100 }, { maxPages: 1 });
            expect(sent).toHaveBeenCalledExactlyOnceWith(nativeReplyText);
        } finally {
            who.mockRestore();
            read.mockRestore();
        }
    });

    it('returns an unknown outcome after one click when X supplies no confirmation', async () => {
        const { run, sent } = nativeReplyPage({ toasts: null });
        await expect(run()).rejects.toMatchObject({ outcome: 'unknown', code: 'outcome_unknown' });
        expect(sent).toHaveBeenCalledExactlyOnceWith(nativeReplyText);
    });

    it('waits for a delayed inline reply editor without clicking another post', async () => {
        const { run, sent, unrelatedClick, page } = nativeReplyPage({ fallback: true });
        await expect(run()).resolves.toMatchObject([{ status: 'success' }]);
        expect(page.goto).toHaveBeenCalledTimes(2);
        expect(sent).toHaveBeenCalledExactlyOnceWith(nativeReplyText);
        expect(unrelatedClick).not.toHaveBeenCalled();
    });

    it('fails closed when the target reply editor is unavailable', async () => {
        const { run, sent, unrelatedClick } = nativeReplyPage({ fallback: true, blocked: true });
        await expect(run()).rejects.toThrow('Could not find the reply button on the target tweet');
        expect(sent).not.toHaveBeenCalled();
        expect(unrelatedClick).not.toHaveBeenCalled();
    });

    it('does not classify a failed-to-send status as successful', async () => {
        const { run, sent } = nativeReplyPage({ toasts: 'Your post was not sent. Try again.' });
        await expect(run()).rejects.toThrow('Your post was not sent');
        expect(sent).toHaveBeenCalledTimes(1);
    });

    it('treats an X success toast as success after a Promise was collected error', async () => {
        const cmd = getRegistry().get('twitter/reply');
        expect(cmd?.func).toBeTypeOf('function');
        const evaluate = vi.fn()
            .mockResolvedValueOnce({ ok: true }) // insert reply text
            .mockResolvedValueOnce({ ok: true }) // click Reply
            .mockRejectedValueOnce(new Error('{"code":-32000,"message":"Promise was collected"}'))
            .mockResolvedValueOnce({
                ok: true,
                message: 'Reply posted successfully.',
                url: 'https://x.com/me/status/123',
            });
        const page = createPageMock([], { evaluate });

        const result = await cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'toast recovery',
        });

        expect(page.wait).toHaveBeenCalledWith(2);
        expect(result).toEqual([{
            status: 'success',
            message: 'Reply posted successfully.',
            text: 'toast recovery',
            url: 'https://x.com/me/status/123',
        }]);
    });

    // Run the click + completion polling scripts against a DOM so current
    // submit evidence is tested instead of just trusting mocked evaluate rows.
    const runReplyAgainstDom = async (html, text, { afterClickHtml = '' } = {}) => {
        const cmd = getRegistry().get('twitter/reply');
        const dom = new JSDOM(`<!doctype html><body><form><div data-testid="tweetTextarea_0" contenteditable="true"></div><button type="button" data-testid="tweetButton">Reply</button></form>${html}</body>`, {
            url: 'https://x.com/compose/post?in_reply_to=2040254679301718161',
            runScripts: 'outside-only',
        });
        dom.window.setTimeout = (callback) => {
            callback();
            return 0;
        };
        dom.window.HTMLElement.prototype.getClientRects = () => [{ width: 10, height: 10 }];
        let evaluateCount = 0;
        const page = createPageMock([], {
            evaluate: vi.fn((script) => {
                evaluateCount += 1;
                if (evaluateCount === 1) {
                    dom.window.document.querySelector('[contenteditable]').textContent = text;
                    return Promise.resolve({ ok: true });
                }
                if (evaluateCount === 2) {
                    const result = dom.window.eval(script);
                    if (afterClickHtml) {
                        dom.window.document.body.insertAdjacentHTML('beforeend', afterClickHtml);
                    }
                    return Promise.resolve(result);
                }
                return Promise.resolve(dom.window.eval(script));
            }),
        });

        return cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text,
        });
    };

    it('does not report reply success from a cleared composer without a fresh toast', async () => {
        await expect(runReplyAgainstDom('', 'cleared reply')).rejects.toMatchObject({
            name: 'WriteOutcomeUnknownError',
            code: 'outcome_unknown',
            exitCode: 1,
            outcome: 'unknown',
            hint: expect.stringContaining('Check the original tweet'),
        });
    });

    it('ignores a reply success toast that existed before clicking Reply', async () => {
        const oldToast = `
            <div role="alert">Your post was sent. <a href="/me/status/3333333333333333333">View</a></div>
        `;

        await expect(runReplyAgainstDom(oldToast, 'old reply toast')).rejects.toMatchObject({
            name: 'WriteOutcomeUnknownError',
            code: 'outcome_unknown',
            exitCode: 1,
            outcome: 'unknown',
            hint: expect.stringContaining('Check the original tweet'),
        });
    });

    it('returns the permalink from a fresh reply success toast only', async () => {
        const timeline = '<article><a href="/nasa/status/1111111111111111111">someone else</a></article>';
        const toast = `
            <div role="alert">Your post was sent. <a href="/me/status/4444444444444444444">View</a></div>
        `;

        await expect(runReplyAgainstDom(timeline, 'fresh reply toast', { afterClickHtml: toast })).resolves.toEqual([
            {
                status: 'success',
                message: 'Reply posted successfully.',
                text: 'fresh reply toast',
                url: 'https://x.com/me/status/4444444444444444444',
            },
        ]);
    });

    it('does not export a reply permalink from an untrusted toast link host', async () => {
        const toast = `
            <div role="alert">Your post was sent. <a href="https://example.com/me/status/5555555555555555555">View</a></div>
        `;

        await expect(runReplyAgainstDom('', 'reply bad host', { afterClickHtml: toast })).resolves.toEqual([
            { status: 'success', message: 'Reply posted successfully.', text: 'reply bad host' },
        ]);
    });

    it('unwraps Browser Bridge envelopes for reply action results', async () => {
        const cmd = getRegistry().get('twitter/reply');
        const page = createPageMock([
            { session: 'site:twitter', data: { ok: true } },
            { session: 'site:twitter', data: { ok: true } },
            {
                session: 'site:twitter',
                data: {
                    ok: true,
                    message: 'Reply posted successfully.',
                    url: 'https://x.com/me/status/6666666666666666666',
                },
            },
        ]);

        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'wrapped reply',
        })).resolves.toEqual([{
            status: 'success',
            message: 'Reply posted successfully.',
            text: 'wrapped reply',
            url: 'https://x.com/me/status/6666666666666666666',
        }]);
    });

    it('fails closed when reply completion returns a malformed status URL', async () => {
        const cmd = getRegistry().get('twitter/reply');
        const page = createPageMock([
            { ok: true },
            { ok: true },
            { ok: true, message: 'Reply posted successfully.', url: 'https://example.com/me/status/7777777777777777777' },
        ]);

        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'bad reply url',
        })).rejects.toMatchObject({ outcome: 'unknown', cause: { message: expect.stringContaining('malformed status url') } });
    });

    it('rejects using --image and --image-url together', async () => {
        const cmd = getRegistry().get('twitter/reply');
        expect(cmd?.func).toBeTypeOf('function');
        const page = createPageMock([]);
        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161?s=20',
            text: 'nope',
            image: '/tmp/a.png',
            'image-url': 'https://example.com/a.png',
        })).rejects.toThrow(CommandExecutionError);
    });
    it('rejects malformed tweet URLs before any browser interaction', () => {
        // buildReplyComposerUrl runs parseTweetUrl synchronously; substring matches
        // and off-domain hosts now throw ArgumentError instead of silently
        // producing a wrong-host /compose/post URL.
        expect(() => __test__.buildReplyComposerUrl('https://x.com/alice/home')).toThrow(ArgumentError);
        expect(() => __test__.buildReplyComposerUrl('https://x.com.evil.com/alice/status/2040254679301718161')).toThrow(ArgumentError);
        expect(() => __test__.buildReplyComposerUrl('not a url')).toThrow(ArgumentError);
    });
    it('builds the reply composer URL for both /<user>/status/<id> and /i/status/<id> shapes', () => {
        expect(__test__.buildReplyComposerUrl('https://x.com/_kop6/status/2040254679301718161?s=20'))
            .toBe('https://x.com/compose/post?in_reply_to=2040254679301718161');
        expect(__test__.buildReplyComposerUrl('https://x.com/i/status/2040318731105313143'))
            .toBe('https://x.com/compose/post?in_reply_to=2040318731105313143');
    });
});

describe('twitter image helpers (utils.js)', () => {
    it('rejects invalid image paths early', () => {
        expect(() => utilsTest.resolveImagePath('/tmp/does-not-exist.png'))
            .toThrow(ArgumentError);
    });
    it('prefers content-type when resolving remote image extensions', () => {
        expect(utilsTest.resolveImageExtension('https://example.com/no-ext', 'image/webp')).toBe('.webp');
        expect(utilsTest.resolveImageExtension('https://example.com/a.jpeg?x=1', null)).toBe('.jpeg');
    });

    it('classifies CDP NotAllowed file-input failures as recoverable', () => {
        expect(utilsTest.isRecoverableFileInputError(new Error('NotAllowedError: Not allowed'))).toBe(true);
        expect(utilsTest.isRecoverableFileInputError(new Error('ProtocolError: not-allowed'))).toBe(true);
        expect(utilsTest.isRecoverableFileInputError(new Error('Permission denied'))).toBe(false);
    });

    it('fails closed when a composer image preview never appears', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-twitter-helper-'));
        const imagePath = path.join(tempDir, 'missing-preview.png');
        fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const page = createPageMock([{ ok: false, message: 'Image upload timed out (30s).' }], {
            setFileInput: vi.fn().mockResolvedValue(undefined),
        });

        await expect(utilsTest.attachComposerImage(page, imagePath)).rejects.toThrow('Image upload timed out');
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('does not treat an empty attachments container as uploaded media', async () => {
        const runMediaReadyProbe = async (html) => {
            const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
                url: 'https://x.com/compose/post',
                runScripts: 'outside-only',
            });
            dom.window.setTimeout = (callback) => {
                callback();
                return 0;
            };
            const page = {
                evaluate: vi.fn(async (script) => dom.window.eval(script)),
            };
            return utilsTest.waitForComposerMediaReady(page, 1);
        };

        await expect(runMediaReadyProbe('<div data-testid="attachments"></div>'))
            .resolves.toMatchObject({ ok: false });
        await expect(runMediaReadyProbe('<div data-testid="attachments"><img src="blob:https://x.com/1"></div>'))
            .resolves.toMatchObject({ ok: true, previewCount: 1 });
    });
});
