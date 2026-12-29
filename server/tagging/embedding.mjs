import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { check, digest, write } from './base.mjs';

const rev = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
const files = [
  ['tokenizer_config.json', 443, 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b'],
  ['tokenizer.json', 17082730, '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39'],
  ['onnx/model_quantized.onnx', 118308185, 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193'],
];
export const profile = {
  profileId: 'e5small-q8-' + rev.slice(0, 8) + '-v1',
  dimension: 384,
  source: 'https://huggingface.co/Xenova/multilingual-e5-small',
  license: 'MIT (intfloat/multilingual-e5-small)',
  bytes: files.reduce((n, f) => n + f[1], 0),
  installable: true,
};

export async function install(dir, progress, signal) {
  let done = 0;
  for (const [name, size, hash] of files) {
    const response = await fetch(profile.source + '/resolve/' + rev + '/' + name, { signal });
    check(response.ok, 'MODEL_DOWNLOAD', 503);
    const data = Buffer.alloc(size);
    let i = 0,
      last = 0;
    for await (const part of response.body) {
      check(i + part.length <= size, 'MODEL_INTEGRITY', 503);
      data.set(part, i);
      i += part.length;
      if (i - last > 4194304) {
        await progress(done + i);
        last = i;
      }
    }
    check(i === size && digest(data) === hash, 'MODEL_INTEGRITY', 503);
    await write(join(dir, name), data);
    done += i;
    await progress(done);
  }
}
async function runtime(dir) {
  const [{ Tokenizer }, ort] = await Promise.all([import('@huggingface/tokenizers'), import('onnxruntime-node')]);
  const data = [];
  for (const [name, size, hash] of files) {
    const b = await readFile(join(dir, name));
    check(b.length === size && digest(b) === hash, 'MODEL_INTEGRITY', 503);
    data.push(b);
  }
  const tok = new Tokenizer(JSON.parse(data[1]), JSON.parse(data[0]));
  const session = await ort.InferenceSession.create(data[2], { executionProviders: ['cpu'], intraOpNumThreads: 2 });
  async function encode(ids) {
    const shape = [1, ids.length],
      inputs = {};
    for (const name of session.inputNames) {
      const values = name === 'input_ids' ? ids : new Array(ids.length).fill(name === 'attention_mask' ? 1 : 0);
      inputs[name] = new ort.Tensor('int64', BigInt64Array.from(values, BigInt), shape);
    }
    const out = (await session.run(inputs)).last_hidden_state;
    const vec = new Float32Array(384);
    check(out.dims[2] === 384, 'MODEL_RUNTIME', 503);
    for (let i = 0; i < out.data.length; i++) vec[i % 384] += out.data[i];
    const norm = Math.hypot(...vec);
    check(norm > 0 && Number.isFinite(norm), 'MODEL_RUNTIME', 503);
    return vec.map((x) => x / norm);
  }
  return async (text, query) => {
    const result = [];
    async function split(from, to) {
      const ids = tok.encode((query ? 'query: ' : 'passage: ') + text.slice(from, to)).ids;
      if (ids.length <= 512) {
        result.push({ from, to, vector: await encode(ids) });
        return;
      }
      let mid = Math.floor((from + to) / 2);
      if (/[\uDC00-\uDFFF]/.test(text[mid])) mid--;
      check(mid > from && mid < to);
      let next = Math.max(from + 1, mid - 12);
      if (/[\uDC00-\uDFFF]/.test(text[next])) next++;
      await split(from, mid);
      await split(next, to);
    }
    await split(0, text.length);
    return result;
  };
}
if (!isMainThread && workerData?.embedding) {
  let ready;
  parentPort.on('message', async ({ key, text, query }) => {
    try {
      ready ??= runtime(workerData.embedding);
      const result = await (await ready)(text, query);
      parentPort.postMessage({ key, result });
    } catch (e) {
      parentPort.postMessage({ key, error: e.code === 'MODEL_INTEGRITY' ? e.code : 'MODEL_RUNTIME' });
    }
  });
}
export function encoder(dir) {
  let worker,
    seq = 0;
  const pending = new Map();
  function close() {
    const old = worker;
    worker = null;
    for (const p of pending.values()) p.reject(new Error('MODEL_RUNTIME'));
    pending.clear();
    return old?.terminate();
  }
  function embed(text, query = false) {
    if (!worker) {
      const w = (worker = new Worker(new URL(import.meta.url), { workerData: { embedding: dir }, execArgv: [] }));
      w.on('message', ({ key, result, error }) => {
        const p = pending.get(key);
        pending.delete(key);
        if (error) p?.reject(Object.assign(new Error(error), { code: error }));
        else p?.resolve(result);
      });
      w.on('error', () => {
        if (worker === w) close();
      });
      w.on('exit', () => {
        if (worker === w) close();
      });
    }
    return new Promise((resolve, reject) => {
      const key = ++seq;
      pending.set(key, { resolve, reject });
      worker.postMessage({ key, text, query });
    });
  }
  return { embed, close };
}
