/* Optional, on-device semantic embeddings. Failure is always non-fatal. */
let extractorPromise;
let unavailableReason = null;

async function getExtractor() {
  if (unavailableReason) throw new Error(unavailableReason);
  if (!extractorPromise) extractorPromise = (async () => {
    // The worker and model live in the browser. This optional CDN import is not
    // a recommendation API; network failure falls back to local TF-IDF ranking.
    const { pipeline, env } = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2");
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    return pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" });
  })().catch(error => {
    unavailableReason = error?.message || "Semantic model unavailable";
    extractorPromise = null;
    throw error;
  });
  return extractorPromise;
}

self.addEventListener("message", async event => {
  const { requestId, texts } = event.data || {};
  if (!requestId || !Array.isArray(texts)) return;
  try {
    const extractor = await getExtractor();
    const output = await extractor(texts, { pooling: "mean", normalize: true });
    let vectors = output?.tolist?.() || output?.data;
    if (ArrayBuffer.isView(vectors)) {
      const dimension = output.dims?.at(-1) || Math.floor(vectors.length / texts.length);
      vectors = Array.from({ length: texts.length }, (_, i) => Array.from(vectors.slice(i * dimension, (i + 1) * dimension)));
    }
    if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new Error("Unexpected embedding output");
    self.postMessage({ requestId, vectors });
  } catch (error) {
    self.postMessage({ requestId, unavailable: true, error: error?.message || "Semantic model unavailable" });
  }
});
