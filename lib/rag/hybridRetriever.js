/**
 * Hybrid Retriever with CRAG Confidence Gate
 * Combines BM25 + Dense search via Reciprocal Rank Fusion
 * Implements Corrective RAG gating from the RAG dataset guide
 */

import { getVectorStore } from './vectorStore.js';
import { getBM25 } from './bm25.js';
import { embedText } from '../azure/embeddings.js';

// Medical synonym mappings (simplified UMLS-style expansion)
const MEDICAL_SYNONYMS = {
  'heart attack': ['myocardial infarction', 'MI', 'acute coronary syndrome'],
  'myocardial infarction': ['heart attack', 'MI', 'acute coronary syndrome'],
  'high blood pressure': ['hypertension', 'HTN', 'elevated blood pressure'],
  'hypertension': ['high blood pressure', 'HTN', 'elevated blood pressure'],
  'diabetes': ['diabetes mellitus', 'DM', 'hyperglycemia'],
  'diabetes mellitus': ['diabetes', 'DM', 'hyperglycemia'],
  'stroke': ['cerebrovascular accident', 'CVA', 'brain attack'],
  'chest pain': ['angina', 'thoracic pain', 'chest discomfort'],
  'shortness of breath': ['dyspnea', 'SOB', 'breathlessness'],
  'dyspnea': ['shortness of breath', 'SOB', 'breathlessness'],
  'headache': ['cephalalgia', 'head pain', 'cranial pain'],
  'fever': ['pyrexia', 'elevated temperature', 'febrile'],
  'cough': ['tussis'],
  'nausea': ['emesis', 'queasiness'],
  'vomiting': ['emesis', 'throwing up'],
  'fatigue': ['tiredness', 'exhaustion', 'asthenia', 'lethargy'],
  'depression': ['major depressive disorder', 'MDD', 'depressive disorder'],
  'anxiety': ['generalized anxiety disorder', 'GAD', 'anxious'],
  'asthma': ['bronchial asthma', 'reactive airway disease'],
  'pneumonia': ['lung infection', 'pulmonary infection'],
  'urinary tract infection': ['UTI', 'bladder infection', 'cystitis'],
  'uti': ['urinary tract infection', 'bladder infection', 'cystitis'],
  'copd': ['chronic obstructive pulmonary disease', 'emphysema', 'chronic bronchitis'],
  'chronic obstructive pulmonary disease': ['COPD', 'emphysema', 'chronic bronchitis'],
  'cancer': ['malignancy', 'neoplasm', 'carcinoma', 'tumor'],
  'pain': ['algesia', 'nociception', 'discomfort', 'ache'],
  'swelling': ['edema', 'inflammation', 'tumescence'],
  'rash': ['dermatitis', 'skin eruption', 'exanthem'],
  'dizziness': ['vertigo', 'lightheadedness', 'presyncope'],
  'constipation': ['obstipation', 'difficult bowel movement'],
  'diarrhea': ['loose stools', 'watery stools', 'GI upset'],
  'insomnia': ['sleeplessness', 'sleep disorder', 'difficulty sleeping'],
  'obesity': ['overweight', 'adiposity', 'high BMI'],
  'allergic reaction': ['anaphylaxis', 'hypersensitivity', 'allergic response'],
  'aspirin': ['acetylsalicylic acid', 'ASA'],
  'ibuprofen': ['advil', 'motrin', 'NSAID'],
  'acetaminophen': ['tylenol', 'paracetamol', 'APAP', 'dolo', 'calpol', 'panadol'],
  'paracetamol': ['acetaminophen', 'tylenol', 'APAP', 'dolo', 'calpol', 'panadol'],
  'dolo': ['paracetamol', 'acetaminophen', 'tylenol', 'dolo 650'],
  'calpol': ['paracetamol', 'acetaminophen', 'tylenol', 'pediatric paracetamol'],
  'metformin': ['glucophage', 'biguanide'],
  'lisinopril': ['zestril', 'prinivil', 'ACE inhibitor'],
  'atorvastatin': ['lipitor', 'statin'],
  'amoxicillin': ['amoxil', 'penicillin-type antibiotic'],
  'omeprazole': ['prilosec', 'proton pump inhibitor', 'PPI'],
};

/**
 * Expand query with medical synonyms (simplified UMLS expansion)
 */
function expandQuery(query) {
  const lowerQuery = query.toLowerCase();
  const expansions = [];

  for (const [term, synonyms] of Object.entries(MEDICAL_SYNONYMS)) {
    if (lowerQuery.includes(term)) {
      expansions.push(...synonyms.slice(0, 2)); // Add top 2 synonyms
    }
  }

  if (expansions.length > 0) {
    return `${query} ${expansions.join(' ')}`;
  }
  return query;
}

/**
 * Reciprocal Rank Fusion (RRF)
 * Combines rankings from BM25 and dense search
 */
function reciprocalRankFusion(bm25Results, denseResults, k = 60) {
  const scores = new Map();
  const docMap = new Map();

  // Score BM25 results
  bm25Results.forEach((doc, rank) => {
    const key = doc.id;
    scores.set(key, (scores.get(key) || 0) + 1 / (k + rank));
    docMap.set(key, doc);
  });

  // Score dense results
  denseResults.forEach((doc, rank) => {
    const key = doc.id;
    scores.set(key, (scores.get(key) || 0) + 1 / (k + rank));
    if (!docMap.has(key)) {
      docMap.set(key, doc);
    }
  });

  // Sort by combined RRF score
  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id, score]) => ({
      ...docMap.get(id),
      rrfScore: score,
    }));
}

/**
 * CRAG Confidence Gate
 * Decides whether retrieval quality is sufficient for generation.
 * CORRECT   → proceed normally with retrieved chunks
 * AMBIGUOUS → proceed with caution (pass chunks but flag low confidence)
 * INCORRECT → return empty results; forces safe-fallback in evidence agent
 *
 * Thresholds calibrated for k=60 RRF:
 *   - Single list rank-0 hit:  1/(60+0) ≈ 0.0167
 *   - Both lists rank-0 hit:  ~0.0333
 */
function cragGate(results, threshold = { correct: 0.018, ambiguous: 0.008 }) {
  if (!results || results.length === 0) {
    return { status: 'INCORRECT', results: [], avgScore: 0 };
  }

  const topScore = results[0]?.rrfScore || 0;
  const top5 = results.slice(0, 5);
  const avgScore = top5.reduce((sum, r) => sum + (r.rrfScore || 0), 0) / top5.length;

  if (topScore >= threshold.correct) {
    return { status: 'CORRECT', results: top5, avgScore };
  } else if (topScore >= threshold.ambiguous) {
    // Pass chunks but mark as ambiguous so evidence agent can hedge
    return { status: 'AMBIGUOUS', results: top5, avgScore };
  } else {
    // Poor match — return NO chunks to prevent grounding on irrelevant content
    // The evidence agent will tell the conversational agent to give safe-only advice
    return { status: 'INCORRECT', results: [], avgScore };
  }
}

// ─── In-memory query cache (Phase 2a) ────────────────────────────────────────
// Caches hybridRetrieve results keyed on normalized query + topK.
// TTL: 5 minutes. Max entries: 200 (covers a busy session easily).
const _ragCache = new Map();
const RAG_CACHE_TTL_MS = 5 * 60 * 1000;
const RAG_CACHE_MAX = 200;

function _cacheKey(query, topK) {
  return `${topK}:${query.toLowerCase().trim().replace(/\s+/g, ' ')}`;
}

function _cacheGet(key) {
  const entry = _ragCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > RAG_CACHE_TTL_MS) {
    _ragCache.delete(key);
    return null;
  }
  return entry.value;
}

function _cacheSet(key, value) {
  if (_ragCache.size >= RAG_CACHE_MAX) {
    // Evict oldest
    _ragCache.delete(_ragCache.keys().next().value);
  }
  _ragCache.set(key, { value, ts: Date.now() });
}

// ─── Clinical priority boost (Phase 3b) ──────────────────────────────────────
const PRIORITY_BOOST = { emergency: 1.3, urgent: 1.15, routine: 1.0 };

function applyPriorityBoost(results) {
  return results
    .map(r => ({
      ...r,
      rrfScore: r.rrfScore * (PRIORITY_BOOST[r.metadata?.clinical_priority] || 1.0),
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore);
}

// ─── HyQE dedup + merge (Phase 3a) ───────────────────────────────────────────
// HyQE documents have metadata.hyqe=true and point to a sourceId (original chunk).
// After RRF, we:
// 1. Collect extra RRF scores from HyQE hits, keyed to their sourceId
// 2. Remove HyQE docs from the result list
// 3. Add those scores to the matching original chunks (query-to-query boost)
// 4. If original wasn't retrieved at all, promote it from the vector store
function mergeHyQEScores(fused, vectorStore) {
  const hyqeBoost = new Map(); // sourceId → accumulated extra score

  for (const r of fused) {
    if (r.metadata?.hyqe && r.metadata?.sourceId) {
      hyqeBoost.set(r.metadata.sourceId, (hyqeBoost.get(r.metadata.sourceId) || 0) + r.rrfScore);
    }
  }

  if (hyqeBoost.size === 0) return fused; // nothing to merge

  // Remove HyQE docs and boost original chunks
  const nonHyQE = fused.filter(r => !r.metadata?.hyqe);
  const boosted = nonHyQE.map(r => ({
    ...r,
    rrfScore: r.rrfScore + (hyqeBoost.get(r.id) || 0),
  }));

  // Promote sources that only appeared via HyQE (not in direct retrieval)
  const existingIds = new Set(nonHyQE.map(r => r.id));
  for (const [sourceId, extraScore] of hyqeBoost) {
    if (!existingIds.has(sourceId)) {
      const source = vectorStore.getById(sourceId);
      if (source) {
        boosted.push({ ...source, rrfScore: extraScore });
      }
    }
  }

  return boosted.sort((a, b) => b.rrfScore - a.rrfScore);
}

/**
 * Main hybrid retrieval function
 * Pipeline: expand → BM25 + dense → RRF → HyQE merge → priority boost → CRAG gate
 */
export async function hybridRetrieve(query, options = {}) {
  const {
    topK = 5,
    expandSynonyms = true,
    filters = {},
  } = options;

  // Cache lookup — same query within 5 min returns instantly
  const cacheKey = _cacheKey(query, topK);
  const cached = _cacheGet(cacheKey);
  if (cached) {
    return cached;
  }

  // Step 1: Synonym expansion
  const expandedQuery = expandSynonyms ? expandQuery(query) : query;

  // Step 2: BM25 search (keyword) — only against non-HyQE docs
  const bm25 = getBM25();
  const bm25Results = bm25.search(expandedQuery, 50);

  // Step 3: Dense search (semantic) — searches all docs including HyQE
  const vectorStore = getVectorStore();
  let denseResults = [];

  try {
    const queryEmbedding = await embedText(query);
    denseResults = vectorStore.search(queryEmbedding, {
      topK: 80,  // Increased to capture HyQE matches
      filters,
    });
  } catch (error) {
    console.error('[HybridRetriever] Dense search failed, falling back to BM25 only:', error.message);
  }

  // Step 4: Reciprocal Rank Fusion
  const fused = reciprocalRankFusion(bm25Results, denseResults);

  // Step 5: HyQE score merge — boost original chunks found via hypothetical query embeddings
  const fusedMerged = mergeHyQEScores(fused, vectorStore);

  // Step 6: Clinical priority boost — emergency/urgent chunks rank higher
  const boosted = applyPriorityBoost(fusedMerged);

  // Step 7: CRAG confidence gate
  const gateResult = cragGate(boosted);

  const result = {
    status: gateResult.status,
    avgScore: gateResult.avgScore,
    // INCORRECT already returns [] from cragGate; CORRECT/AMBIGUOUS sliced to topK
    results: gateResult.results.slice(0, topK),
    totalCandidates: boosted.length,
    queryExpanded: expandedQuery !== query,
  };

  _cacheSet(cacheKey, result);
  return result;
}

export { expandQuery, reciprocalRankFusion, cragGate };
