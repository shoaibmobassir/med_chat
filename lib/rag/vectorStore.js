/**
 * In-Memory Vector Store
 * Cosine similarity search with metadata filtering
 * Inspired by MedAgent-Pro's knowledge base architecture
 */

import { EMBEDDING_DIMS } from '../azure/embeddings.js';

class VectorStore {
  constructor() {
    this.documents = [];   // { id, text, embedding, metadata }
    this.initialized = false;
  }

  /**
   * Add a document with its embedding
   */
  addDocument(id, text, embedding, metadata = {}) {
    this.documents.push({ id, text, embedding, metadata });
  }

  /**
   * Add multiple documents at once
   */
  addDocuments(docs) {
    for (const doc of docs) {
      this.addDocument(doc.id, doc.text, doc.embedding, doc.metadata);
    }
  }

  /**
   * Cosine similarity between two vectors
   */
  cosineSimilarity(a, b) {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
    if (denominator === 0) return 0;
    return dotProduct / denominator;
  }

  /**
   * Search for similar documents
   * @param {number[]} queryEmbedding - Query vector
   * @param {object} options - Search options
   * @returns {Array} Top-k results with scores
   */
  search(queryEmbedding, options = {}) {
    const {
      topK = 50,
      minScore = 0.0,
      filters = {},
    } = options;

    let candidates = this.documents;

    // Apply metadata filters (pre-filter before similarity - per RAG guide optimization)
    if (Object.keys(filters).length > 0) {
      candidates = candidates.filter(doc => {
        return Object.entries(filters).every(([key, value]) => {
          if (Array.isArray(value)) {
            return value.includes(doc.metadata[key]);
          }
          return doc.metadata[key] === value;
        });
      });
    }

    // Compute similarities
    const scored = candidates.map(doc => ({
      ...doc,
      score: this.cosineSimilarity(queryEmbedding, doc.embedding),
    }));

    // Filter by minimum score and sort
    return scored
      .filter(doc => doc.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  /**
   * Get total document count
   */
  get size() {
    return this.documents.length;
  }

  /**
   * Get a document by ID (used for HyQE source promotion)
   */
  getById(id) {
    return this.documents.find(d => d.id === id) || null;
  }

  /**
   * Clear all documents
   */
  clear() {
    this.documents = [];
    this.initialized = false;
  }
}

// Singleton instance
let instance = null;

export function getVectorStore() {
  if (!instance) {
    instance = new VectorStore();
  }
  return instance;
}

export { VectorStore };
