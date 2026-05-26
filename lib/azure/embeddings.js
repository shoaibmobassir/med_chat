/**
 * Azure AI Foundry Embedding Client
 * embed-v-4-0 primary, Cohere-embed-v3-multilingual fallback
 */
import { client } from './client.js';

const EMBEDDING_MODELS = [
  process.env.AZURE_EMBEDDING_MODEL || 'embed-v-4-0',
  process.env.AZURE_EMBEDDING_FALLBACK || 'Cohere-embed-v3-multilingual',
];

const EMBEDDING_DIMS = parseInt(process.env.EMBEDDING_DIMS || '1536', 10);

// Simple LRU cache for embeddings
const cache = new Map();
const CACHE_MAX = 2000;

function getCacheKey(text) {
  // Simple hash
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return `emb_${hash}`;
}

/**
 * Generate embeddings for a single text
 */
export async function embedText(text) {
  const cacheKey = getCacheKey(text);
  if (cache.has(cacheKey)) {
    return cache.get(cacheKey);
  }

  let lastError = null;

  for (const model of EMBEDDING_MODELS) {
    try {
      const response = await client.embeddings.create({
        model,
        input: [text],  // API requires array input, not plain string
      });

      const embedding = response.data[0].embedding;

      // Cache result
      if (cache.size >= CACHE_MAX) {
        const firstKey = cache.keys().next().value;
        cache.delete(firstKey);
      }
      cache.set(cacheKey, embedding);

      return embedding;
    } catch (error) {
      console.error(`[Embedding] Model ${model} failed:`, error.message);
      lastError = error;
      continue;
    }
  }

  throw new Error(`All embedding models failed. Last error: ${lastError?.message}`);
}

/**
 * Generate embeddings for multiple texts (batch)
 */
export async function embedBatch(texts) {
  const results = [];
  // Process in batches of 16 for rate limiting
  const batchSize = 16;

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const promises = batch.map(text => embedText(text));
    const batchResults = await Promise.all(promises);
    results.push(...batchResults);
  }

  return results;
}

export { EMBEDDING_DIMS };
