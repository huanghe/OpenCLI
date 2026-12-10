import * as fs from 'node:fs';
import * as path from 'node:path';
import { CommandExecutionError, WriteOutcomeUnknownError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { parseTweetUrl, resolveLoggedInTwitterUser, unwrapBrowserResult } from './shared.js';
import {
    COMPOSER_FILE_INPUT_SELECTOR,
    attachComposerImage,
    buildTwitterToastClassifierSource,
    downloadRemoteImage,
    resolveImagePath,
} from './utils.js';

const NATIVE_REPLY_SELECTOR = 'textarea[aria-label="Post your reply"], textarea[placeholder="Post your reply"]';
const LEGACY_EDITOR_SELECTOR = '[data-testid="tweetTextarea_0"]';
const COMPOSER_SELECTOR = `${NATIVE_REPLY_SELECTOR}, ${LEGACY_EDITOR_SELECTOR}`;
const REPLY_TOAST_SELECTOR = '[role="alert"], [role="status"], [data-testid="toast"]';

function replyEditorInPage() {
    const visible = (el) => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
    const editors = Array.from(document.querySelectorAll(REPLY_EDITOR_SELECTOR));
    return editors.find(el => visible(el) && !el.disabled && !el.readOnly && el.closest('[role="dialog"]'))
        ?? editors.find(el => visible(el) && !el.disabled && !el.readOnly);
}

const REPLY_EDITOR_JS = `
    const REPLY_EDITOR_SELECTOR = ${JSON.stringify(COMPOSER_SELECTOR)};
    const findEditor = ${replyEditorInPage.toString()};
`;
const SUBMIT_POLL_MS = 500;
const SUBMIT_TIMEOUT_MS = 15_000;

function buildReplyComposerUrl(rawUrl) {
    // Replaces the legacy local extractTweetId which used `/\/status\/(\d+)/`
    // (silent: matched `/status/1234567` on substring `/status/123` and
    // accepted any host). parseTweetUrl bubbles ArgumentError on
    // malformed/off-domain inputs.
    const target = parseTweetUrl(rawUrl);
    return `https://x.com/compose/post?in_reply_to=${target.id}`;
}

function isPromiseCollectedError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.includes('Promise was collected');
}

function requireReplyActionResult(value, context) {
    const result = unwrapBrowserResult(value);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean') {
        throw new CommandExecutionError(`${context} returned a malformed result.`);
    }
    if (Object.prototype.hasOwnProperty.call(result, 'message') && result.message != null && typeof result.message !== 'string') {
        throw new CommandExecutionError(`${context} returned a malformed message.`);
    }
    if (Object.prototype.hasOwnProperty.call(result, 'url') && result.url != null && typeof result.url !== 'string') {
        throw new CommandExecutionError(`${context} returned a malformed status url.`);
    }
    return result;
}

function validateReplyStatusUrl(result) {
    if (!result.url) return;
    let url;
    try {
        url = new URL(result.url);
    } catch {
        throw new CommandExecutionError('Twitter reply completion returned a malformed status url.');
    }
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    const match = url.pathname.match(/^\/([^/]+)\/status\/(\d+)\/?$/);
    if (url.protocol !== 'https:' || !['x.com', 'twitter.com', 'mobile.twitter.com'].includes(hostname) || !match) {
        throw new CommandExecutionError('Twitter reply completion returned a malformed status url.');
    }
}

async function openReplyComposer(page, rawUrl) {
    await page.goto(buildReplyComposerUrl(rawUrl), { waitUntil: 'load', settleMs: 2500 });
    try {
        await page.wait({ selector: COMPOSER_SELECTOR, timeout: 15 });
        return { ok: true };
    } catch {
        // X sometimes leaves /compose/post?in_reply_to=<id> on the Home
        // timeline behind a loading dialog. Fall back to the canonical tweet
        // page and click the visible Reply action there.
        await page.goto(rawUrl, { waitUntil: 'load', settleMs: 2500 });
        const targetId = parseTweetUrl(rawUrl).id;
        const clicked = requireReplyActionResult(await page.evaluate(`(async () => {
            ${REPLY_EDITOR_JS}
            const targetSuffix = '/status/' + ${JSON.stringify(targetId)};
            const visible = (el) => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
            for (let i = 0; i < 16; i++) {
                if (location.pathname.replace(/\\/$/, '').endsWith(targetSuffix)) {
                    if (findEditor()) return { ok: true };
                    const timeLink = [...document.querySelectorAll('article a:has(time)')]
                        .find(link => link.pathname.replace(/\\/$/, '').endsWith(targetSuffix));
                    const target = timeLink?.closest('article');
                    const btn = [...(target?.querySelectorAll('[data-testid="reply"]') ?? [])]
                        .find(el => el.closest('article') === target && visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
                    if (btn) {
                        btn.click();
                        return { ok: true };
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 500));
            }
            return { ok: false, message: 'Could not find the reply button on the target tweet.' };
        })()`), 'Twitter target reply click');
        if (!clicked?.ok) return clicked;
        await page.wait({ selector: COMPOSER_SELECTOR, timeout: 15 });
        return { ok: true };
    }
}

async function insertReplyText(page, text) {
    return requireReplyActionResult(await page.evaluate(`(async () => {
      try {
          ${REPLY_EDITOR_JS}
          const box = findEditor();
          if (!box) {
              return { ok: false, message: 'Could not find the reply text area. Are you logged in?' };
          }

          const textToInsert = ${JSON.stringify(text)};
          box.focus();
          if (box instanceof HTMLTextAreaElement) {
              if (box.value && box.value !== textToInsert) {
                  return { ok: false, message: 'The reply editor already contains a different draft.' };
              }
              if (box.value !== textToInsert) {
                  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
                  setValue.call(box, textToInsert);
                  box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: textToInsert }));
              }
              await new Promise(resolve => setTimeout(resolve, 100));
              return findEditor()?.value === textToInsert
                  ? { ok: true }
                  : { ok: false, message: 'Could not verify reply text in the composer after typing.' };
          }
          const draft = (box.innerText || box.textContent || '').trim();
          if (draft === textToInsert.trim()) return { ok: true };
          if (draft) return { ok: false, message: 'The reply editor already contains a different draft.' };

          // execCommand('insertText') is more reliable with Twitter's Draft.js editor
          if (!document.execCommand('insertText', false, textToInsert)) {
              // Fallback to paste event if execCommand fails
              const dataTransfer = new DataTransfer();
              dataTransfer.setData('text/plain', textToInsert);
              box.dispatchEvent(new ClipboardEvent('paste', {
                  clipboardData: dataTransfer,
                  bubbles: true,
                  cancelable: true
              }));
          }

          await new Promise(r => setTimeout(r, 1000));
          const normalize = s => String(s || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
          const actual = box.innerText || box.textContent || '';
          if (!normalize(actual).includes(normalize(textToInsert))) {
              return { ok: false, message: 'Could not verify reply text in the composer after typing.', actualText: actual };
          }
          return { ok: true };
      } catch (e) {
          return { ok: false, message: e.toString() };
      }
  })()`), 'Twitter reply text insertion');
}

async function clickReplyButton(page, text, targetId) {
    const iterations = Math.ceil(SUBMIT_TIMEOUT_MS / SUBMIT_POLL_MS);
    const script = `(async () => {
        ${REPLY_EDITOR_JS}
        const expectedText = ${JSON.stringify(text)};
        const targetId = ${JSON.stringify(targetId)};
        const normalize = value => String(value ?? '').replace(/\\s+/g, ' ').trim();
        const visible = el => el.offsetParent !== null || el.getClientRects().length > 0;
        for (let i = 0; i < ${iterations}; i++) {
            const url = new URL(location.href);
            const dedicatedComposer = url.pathname === '/compose/post' && url.searchParams.get('in_reply_to') === targetId;
            const originalPost = url.pathname.replace(/\\/$/, '').endsWith('/status/' + targetId);
            if (url.protocol !== 'https:' || !['x.com', 'www.x.com', 'twitter.com', 'mobile.twitter.com'].includes(url.hostname)
                || (!dedicatedComposer && !originalPost)) {
                return { ok: false, message: 'The reply composer is no longer on the target post.' };
            }

            const editor = findEditor();
            if (editor) {
                const nativeEditor = editor instanceof HTMLTextAreaElement;
                const draftMatches = nativeEditor ? editor.value === expectedText
                    : normalize(editor.innerText || editor.textContent) === normalize(expectedText);
                if (!draftMatches) return { ok: false, message: 'The reply editor no longer contains the requested text.' };

                const scope = nativeEditor ? editor.form : editor.closest('[role="dialog"], form');
                const candidates = [...(scope?.querySelectorAll('button, [role="button"]') ?? [])]
                    .filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
                const identifiable = candidates.filter(el => el.matches('[data-testid="tweetButton"], [data-testid="tweetButtonInline"]')
                    || (nativeEditor && el.getAttribute('type') === 'submit'));
                const buttons = identifiable.length || !nativeEditor ? identifiable
                    : candidates.filter(el => el.textContent.trim() === 'Reply');
                if (buttons.length === 1) {
                    for (const toast of document.querySelectorAll(${JSON.stringify(REPLY_TOAST_SELECTOR)})) {
                        if (visible(toast)) toast.setAttribute('data-opencli-before-reply-toast', 'true');
                    }
                    buttons[0].click();
                    return { ok: true };
                }
            }
            await new Promise(resolve => setTimeout(resolve, ${SUBMIT_POLL_MS}));
        }
        return { ok: false, message: 'Reply button is disabled or not found.' };
    })()`;
    return requireReplyActionResult(await page.evaluateOnce(script), 'Twitter reply click');
}

function replyConfirmationSource(targetId) {
    return `
        const visible = (el) => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
        ${buildTwitterToastClassifierSource(targetId)}
        const checkConfirmation = () => {
            const toasts = Array.from(document.querySelectorAll(${JSON.stringify(REPLY_TOAST_SELECTOR)}))
                .filter(el => visible(el) && !el.hasAttribute('data-opencli-before-reply-toast'));
            const classified = __twClassifySubmitToasts(toasts);
            if (classified?.kind === 'error') return { ok: false, message: classified.message || 'Reply failed to post.' };
            if (classified?.kind === 'success') {
                return { ok: true, message: 'Reply posted successfully.', ...(classified.url ? { url: classified.url } : {}) };
            }
            return { ok: false, unconfirmed: true };
        };
    `;
}

async function waitForReplySent(page, targetId) {
    const iterations = Math.ceil(SUBMIT_TIMEOUT_MS / SUBMIT_POLL_MS);
    const confirmation = replyConfirmationSource(targetId);
    let response;
    try {
        response = await page.evaluate(`(async () => {
            ${confirmation}
            for (let i = 0; i < ${iterations}; i++) {
                const result = checkConfirmation();
                if (!result.unconfirmed) return result;
                await new Promise(resolve => setTimeout(resolve, ${SUBMIT_POLL_MS}));
            }
            return checkConfirmation();
        })()`);
    } catch (err) {
        if (!isPromiseCollectedError(err)) throw err;
        await page.wait(2);
        response = await page.evaluate(`(() => { ${confirmation} return checkConfirmation(); })()`);
    }
    const result = requireReplyActionResult(response, 'Twitter reply completion');
    validateReplyStatusUrl(result);
    if (result.url && parseTweetUrl(result.url).id === targetId) {
        throw new CommandExecutionError('Twitter reply completion returned the original post URL.');
    }
    return result;
}

function replyCreatedAt(id) {
    if (typeof id !== 'string' || !/^\d{1,20}$/.test(id)) return 0;
    // X status IDs encode their timestamp in milliseconds above the low 22 bits.
    return Number(BigInt(id) >> 22n) + 1288834974657;
}

async function readBackReply(page, targetId, text, submittedAt) {
    const { screenName } = await resolveLoggedInTwitterUser(page);
    const { readTwitterThread } = await import('./thread.js');
    const rows = await readTwitterThread(page, { 'tweet-id': targetId, limit: 100 }, { maxPages: 1 });
    const matches = rows.filter(row => row.in_reply_to === targetId
        && row.author.toLowerCase() === screenName.toLowerCase()
        && row.text === text && replyCreatedAt(row.id) >= submittedAt);
    if (matches.length !== 1) return null;
    return { ok: true, message: 'Reply posted successfully.', url: matches[0].url };
}

async function submitReply(page, text, targetId) {
    const typed = await insertReplyText(page, text);
    if (!typed.ok) return typed;
    const submittedAt = Date.now();
    let confirmation;
    let cause;
    try {
        const clicked = await clickReplyButton(page, text, targetId);
        if (!clicked.ok) return clicked;
    } catch (err) {
        // A lost response can occur after the click has already reached X.
        cause = err;
    }

    try {
        confirmation = await waitForReplySent(page, targetId);
        if (confirmation.url || (!confirmation.unconfirmed && !confirmation.ok && !cause)) return confirmation;
    } catch (err) {
        cause ??= err;
    }

    try {
        const reply = await readBackReply(page, targetId, text, submittedAt);
        if (reply) return reply;
    } catch {
        // Readback is best-effort. Preserve any positive submit evidence.
    }
    if (confirmation?.ok) return confirmation;
    const unknown = new WriteOutcomeUnknownError(
        'Reply submission did not complete before timeout or could not be verified.',
        'Check the original tweet before retrying. The reply may already be live.',
    );
    if (cause) unknown.cause = cause;
    throw unknown;
}

cli({
    site: 'twitter',
    name: 'reply',
    access: 'write',
    description: 'Reply to a specific tweet, optionally with a local or remote image',
    domain: 'x.com',
    strategy: Strategy.UI, // Uses the UI directly to input and click post
    browser: true,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to reply to' },
        { name: 'text', type: 'string', required: true, positional: true, help: 'The text content of your reply' },
        { name: 'image', help: 'Optional local image path to attach to the reply' },
        { name: 'image-url', help: 'Optional remote image URL to download and attach to the reply' },
    ],
    columns: ['status', 'message', 'text', 'url'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for twitter reply');
        if (typeof page.evaluateOnce !== 'function') {
            throw new CommandExecutionError('Twitter reply requires a runtime with evaluateOnce support.');
        }
        if (kwargs.image && kwargs['image-url']) {
            throw new CommandExecutionError('Use either --image or --image-url, not both.');
        }
        let localImagePath;
        let cleanupDir;
        try {
            if (kwargs.image) {
                localImagePath = resolveImagePath(kwargs.image);
            } else if (kwargs['image-url']) {
                const downloaded = await downloadRemoteImage(kwargs['image-url']);
                localImagePath = downloaded.absPath;
                cleanupDir = downloaded.cleanupDir;
            }
            // Dedicated composer is normally more reliable than the inline
            // tweet page reply box, but X occasionally leaves that route on the
            // Home timeline behind a loading dialog. openReplyComposer falls
            // back to the target tweet's visible Reply action.
            const target = parseTweetUrl(kwargs.url);
            const composer = await openReplyComposer(page, target.url);
            if (!composer?.ok) {
                throw new CommandExecutionError(composer?.message ?? 'Could not open the reply composer.', 'Open the tweet in the browser and check whether the reply box is available.');
            }
            if (localImagePath) {
                await page.wait({ selector: COMPOSER_FILE_INPUT_SELECTOR, timeout: 20 });
                await attachComposerImage(page, localImagePath);
            }
            const result = await submitReply(page, kwargs.text, target.id);
            if (!result.ok) {
                throw new CommandExecutionError(result.message, 'Nothing was posted. Open the tweet in the browser and retry.');
            }
            return [{
                    status: 'success',
                    message: result.message,
                    text: kwargs.text,
                    ...(result.url ? { url: result.url } : {}),
                    ...(kwargs.image ? { image: kwargs.image } : {}),
                    ...(kwargs['image-url'] ? { 'image-url': kwargs['image-url'] } : {}),
                }];
        } finally {
            if (cleanupDir) {
                fs.rmSync(cleanupDir, { recursive: true, force: true });
            }
        }
    }
});
export const __test__ = {
    buildReplyComposerUrl,
    isPromiseCollectedError,
};
