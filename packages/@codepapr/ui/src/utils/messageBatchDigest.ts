import { sha256, sortedStringify } from '@codepapr/common';
import type { ProjectMessage } from './projectStorage';
import { digestCanonical, MAX_PREFIX_CHARS } from './messageBatchEncoding';
import { encodeOffThread } from './messageBatchWorker';

type Messages = readonly ProjectMessage[];
type Batch = { hash: string; json: string; canonical?: string };
type Memo = { json: string; hash: string | Promise<string> };

// Compare sanitized JSON even when tools mutate an existing object. Keep a
// single oversized entry, weakly keyed so closing a project drops its data.
const recent = new WeakMap<Messages, Memo>();
let large = new WeakMap<Messages, Memo>();
const MAX_CACHED_CHARS = 2 * 1024 * 1024;
const ASYNC_DIGEST_CHARS = 128 * 1024;

async function encodeLarge(json: string, save: boolean): Promise<Batch> {
  if (typeof Worker !== 'undefined') {
    const reply = await encodeOffThread(json, save);
    if (reply) return { hash: reply.hash, canonical: reply.canonical, json };
  }
  const canonical = sortedStringify(JSON.parse(json));
  return { hash: await digestCanonical(canonical), canonical, json };
}

export function describeBatch(
  messages: Messages, source: Messages, mode: 'load' | 'save' = 'load',
): Batch | Promise<Batch> {
  // This is the last access to mutable input before any asynchronous work.
  const json = JSON.stringify(messages);
  const oversized = json.length > MAX_CACHED_CHARS;
  const previous = (oversized ? large : recent).get(source);
  if (previous?.json === json) {
    const { hash } = previous;
    return hash instanceof Promise ? hash.then((result) => ({ hash: result, json })) : { hash, json };
  }

  let result: Batch | Promise<Batch>;
  if (json.length >= ASYNC_DIGEST_CHARS) {
    result = encodeLarge(json, mode === 'save');
  } else {
    const canonical = sortedStringify(messages);
    result = { hash: sha256(canonical), canonical, json };
  }

  if (oversized) {
    recent.delete(source);
    large = new WeakMap();
  } else {
    large.delete(source);
  }
  if (json.length <= MAX_PREFIX_CHARS) {
    const memo: Memo = { json, hash: '' };
    memo.hash = result instanceof Promise ? result.then(({ hash }) => (memo.hash = hash)) : result.hash;
    (oversized ? large : recent).set(source, memo);
  }
  return result;
}
