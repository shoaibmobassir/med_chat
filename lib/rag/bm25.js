/**
 * BM25 Okapi Search
 * Keyword-based retrieval optimized for medical terminology
 * (drug names, ICD codes, dosages, exact terms)
 */

class BM25 {
  constructor(k1 = 1.5, b = 0.75) {
    this.k1 = k1;
    this.b = b;
    this.documents = [];       // { id, text, tokens, metadata }
    this.avgDocLength = 0;
    this.idf = {};             // inverse document frequency per term
    this.docCount = 0;

    // Medical stopwords to filter out
    this.stopwords = new Set([
      'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
      'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
      'should', 'may', 'might', 'shall', 'can', 'to', 'of', 'in', 'for',
      'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during',
      'before', 'after', 'above', 'below', 'between', 'and', 'but', 'or',
      'nor', 'not', 'so', 'yet', 'both', 'either', 'neither', 'each',
      'every', 'all', 'any', 'few', 'more', 'most', 'other', 'some', 'such',
      'no', 'only', 'own', 'same', 'than', 'too', 'very', 'just', 'because',
      'this', 'that', 'these', 'those', 'it', 'its', 'he', 'she', 'they',
      'them', 'their', 'we', 'our', 'you', 'your', 'i', 'me', 'my',
    ]);
  }

  /**
   * Tokenize text for medical domain
   */
  tokenize(text) {
    return text
      .toLowerCase()
      .replace(/[^\w\s\-\.]/g, ' ')       // Keep hyphens and dots for medical terms
      .split(/\s+/)
      .filter(token => token.length > 1 && !this.stopwords.has(token));
  }

  /**
   * Build index from documents
   */
  buildIndex(documents) {
    this.documents = documents.map(doc => ({
      ...doc,
      tokens: this.tokenize(doc.text),
    }));

    this.docCount = this.documents.length;

    // Calculate average document length
    const totalLength = this.documents.reduce((sum, doc) => sum + doc.tokens.length, 0);
    this.avgDocLength = totalLength / this.docCount;

    // Calculate IDF for all terms
    const docFreq = {};
    for (const doc of this.documents) {
      const uniqueTerms = new Set(doc.tokens);
      for (const term of uniqueTerms) {
        docFreq[term] = (docFreq[term] || 0) + 1;
      }
    }

    this.idf = {};
    for (const [term, freq] of Object.entries(docFreq)) {
      // Standard BM25 IDF
      this.idf[term] = Math.log((this.docCount - freq + 0.5) / (freq + 0.5) + 1);
    }
  }

  /**
   * Score a single document against a query
   */
  scoreDocument(queryTokens, doc) {
    let score = 0;
    const docLength = doc.tokens.length;

    // Count term frequencies in document
    const termFreq = {};
    for (const token of doc.tokens) {
      termFreq[token] = (termFreq[token] || 0) + 1;
    }

    for (const term of queryTokens) {
      if (!this.idf[term]) continue;

      const tf = termFreq[term] || 0;
      const idf = this.idf[term];

      // BM25 scoring formula
      const numerator = tf * (this.k1 + 1);
      const denominator = tf + this.k1 * (1 - this.b + this.b * (docLength / this.avgDocLength));

      score += idf * (numerator / denominator);
    }

    return score;
  }

  /**
   * Search with BM25
   */
  search(query, topK = 50) {
    const queryTokens = this.tokenize(query);

    if (queryTokens.length === 0) return [];

    const scored = this.documents.map(doc => ({
      id: doc.id,
      text: doc.text,
      metadata: doc.metadata,
      score: this.scoreDocument(queryTokens, doc),
    }));

    return scored
      .filter(doc => doc.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

// Singleton
let instance = null;

export function getBM25() {
  if (!instance) {
    instance = new BM25();
  }
  return instance;
}

export { BM25 };
