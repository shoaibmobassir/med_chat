/**
 * Mem0-Inspired Conversation Memory System
 * Implements: Extract → Semantic Deduplicate → Update (ADD/UPDATE/DELETE/NOOP)
 * Tracks: facts, questions asked/answered, topics discussed
 * Adaptive completeness scoring with negative-awareness
 */
import { parseCompletion } from '../azure/client.js';

// ─────────────────────────────────────────────
// FACT EXTRACTION PROMPT (mem0 extraction phase)
// ─────────────────────────────────────────────
const FACT_EXTRACT_PROMPT = `You are a medical fact extractor following the Mem0 memory architecture.
Given a conversation between a patient and doctor, extract ATOMIC FACTS from the LATEST exchange.

Return ONLY valid JSON (no markdown, no explanation):
{
  "facts": [
    {
      "text": "natural language statement of the fact",
      "category": "symptom|history|medication|allergy|family|social|vital|lifestyle|demographic|meta",
      "confidence": 0.0-1.0
    }
  ],
  "questionsAskedByDoctor": ["exact question the doctor asked in the latest reply"],
  "questionsAnsweredByPatient": [
    {"question": "what question was answered", "answer": "patient's answer"}
  ],
  "explicitNegatives": ["no allergies", "no family history of X", "not taking medications"]
}

RULES:
- Extract ONLY from the LATEST exchange (last user message + last assistant message)
- Each fact must be a single, atomic, verifiable statement
- "Patient has throbbing headache on forehead" is good
- "Patient has headache and is tired" is BAD (two facts merged)

CRITICAL — PATIENT-ONLY RULE:
- ONLY extract symptoms, medications, and medical history that the PATIENT explicitly stated
- NEVER extract symptoms from items the DOCTOR mentioned in a question (e.g. if doctor asks "do you have headaches?", do NOT create a headache fact unless the patient says "yes I have headaches")
- NEVER extract medications from doctor suggestions, clinical recommendations, or RAG context (e.g. if doctor mentions "paracetamol may help", do NOT add it as a patient medication)
- Medications ONLY from explicit patient statements: "I take X", "I am on X", "I use X", "I have been taking X"

CRITICAL — NEGATIVES vs SYMPTOMS:
- explicitNegatives ONLY when patient explicitly denies something in direct response to a question
- NEVER infer negatives from the doctor listing symptoms the patient didn't mention
- When patient says "no" to a doctor question, only list the specific items they denied
- When patient says "no congestion", "no nausea" → put ONLY in explicitNegatives, NOT in facts
- NEVER create a symptom fact for something the patient DENIED having
- Only create symptom facts for symptoms the patient ACTUALLY HAS and confirmed

CRITICAL — CORRECTIONS:
- If patient uses a correction phrase ("sorry", "actually", "I meant", "no it's"), treat this as superseding the previous answer
- For location corrections: record the corrected location ONLY, not both

MEDICATION FORMAT:
- For medications, use ONLY the drug name: "Dolo 650" not "Patient takes Dolo 650 for relief"
- Category should be "medication" with just the clean drug name as text

For symptoms the patient DOES have, capture OLDCARTS details as separate facts:
  "Patient's headache started 3-4 days ago" (onset)
  "Patient's headache severity is 6-7/10" (severity)
  "Patient's headache is throbbing in character" (character)
- confidence: 1.0 for direct statements, 0.7 for inferred, 0.5 for vague
- questionsAskedByDoctor: Extract the ACTUAL follow-up questions from the doctor's last message
- questionsAnsweredByPatient: Map what the patient answered to what was asked`;

// ─────────────────────────────────────────────
// MEMORY UPDATE PROMPT (mem0 update phase — ADD/UPDATE/DELETE/NOOP)
// ─────────────────────────────────────────────
const MEMORY_UPDATE_PROMPT = `You are a memory management system following the Mem0 architecture.
Given a NEW FACT and a list of EXISTING MEMORIES, decide what operation to perform.

Return ONLY valid JSON:
{
  "operation": "ADD" | "UPDATE" | "DELETE" | "NOOP",
  "targetIndex": null or index of existing memory to update/delete,
  "mergedText": "the merged/updated fact text (only for UPDATE)",
  "reason": "brief reason"
}

OPERATIONS:
- ADD: New fact with no semantic equivalent in existing memories
- UPDATE: Existing memory should be refined/enriched with new info
- DELETE: New fact contradicts an existing memory (replace old with new)
- NOOP: New fact is a duplicate of existing memory (skip)

EXAMPLES:
- New: "Patient has forehead headache" + Existing: "Patient has headache on forehead"
  → NOOP (semantic duplicate)
- New: "Headache severity is 7/10" + Existing: "Patient has headache"
  → UPDATE (enriches existing with severity detail)
- New: "Patient is not taking any medications" + Existing: "Patient takes dolo"
  → Keep both — the first is general, the second is specific and more recent info wins
- New: "Patient stopped taking dolo" + Existing: "Patient takes dolo"
  → DELETE + ADD new fact`;

// ─────────────────────────────────────────────
// EMPTY MEMORY STRUCTURE
// ─────────────────────────────────────────────
export function createEmptyMemory() {
  return {
    // Patient identity
    name: null,
    ageGender: null,

    // Mem0-style fact store
    facts: [],             // Array of { text, category, confidence, turnAdded }
    chiefComplaint: null,

    // Structured clinical data (derived from facts)
    symptoms: [],
    medicalHistory: [],
    medications: [],
    allergies: [],
    familyHistory: [],
    socialHistory: {},
    vitalSigns: {},
    labResults: {},
    lifestyle: [],

    // Explicit negatives (mem0 conflict resolution)
    negatives: [],         // ["no allergies", "no family history"]

    // Question tracking (anti-repetition)
    questionsAsked: [],    // Questions the bot has asked
    questionsAnswered: {}, // { "headache location" → "forehead" }
    topicsDiscussed: [],   // ["headache_location", "severity", "medications"]

    // Readiness scoring (pd_chat approach)
    llmReadinessScore: 0,  // Self-reported by LLM each turn (0.0–1.0)

    // Scoring
    turnCount: 0,
    informationCompleteness: 0,
    lastUpdated: Date.now(),
  };
}

// ─────────────────────────────────────────────
// MAIN EXTRACTION PIPELINE
// ─────────────────────────────────────────────
export async function extractMemory(currentMemory, conversationHistory) {
  const memory = JSON.parse(JSON.stringify(currentMemory)); // deep clone
  // Do NOT overwrite turnCount here — it is managed by the caller (route.js) via increment

  // Get the latest exchange (last user + last assistant message)
  const latestMessages = conversationHistory.slice(-4);
  const latestExchange = latestMessages.map(m =>
    `${m.role === 'user' ? 'Patient' : 'Doctor'}: ${m.content.substring(0, 500)}`
  ).join('\n');

  // Phase 1: Extract atomic facts
  const extractionResult = await extractFacts(latestExchange, memory);

  if (extractionResult) {
    // Phase 2: Deduplicate + Update (mem0 update phase)
    await updateMemoryStore(memory, extractionResult.facts || []);

    // Phase 3: Track questions
    trackQuestions(memory, extractionResult);

    // Phase 4: Track explicit negatives
    if (extractionResult.explicitNegatives?.length > 0) {
      for (const neg of extractionResult.explicitNegatives) {
        if (neg && !memory.negatives.some(n => n.toLowerCase() === neg.toLowerCase())) {
          memory.negatives.push(neg);
        }
      }
    }

    // Phase 5: Rebuild structured data from facts
    rebuildStructuredData(memory);
  }

  // Calculate completeness
  memory.informationCompleteness = calculateCompleteness(memory);
  memory.lastUpdated = Date.now();

  return memory;
}

// ─────────────────────────────────────────────
// PHASE 1: FACT EXTRACTION
// ─────────────────────────────────────────────
async function extractFacts(latestExchange, memory) {
  const existingFactsSummary = memory.facts.slice(-10).map(f => f.text).join('; ');

  const messages = [
    { role: 'system', content: FACT_EXTRACT_PROMPT },
    { role: 'user', content: `EXISTING FACTS (for context, don't re-extract):
${existingFactsSummary || 'None yet'}

LATEST EXCHANGE:
IMPORTANT: "Doctor:" lines below are shown ONLY so you can identify what questions were asked and what the patient answered. NEVER extract facts, symptoms, medications, or medical history from "Doctor:" lines — extract ALL clinical facts EXCLUSIVELY from "Patient:" lines.
${latestExchange}

Extract new atomic facts, questions asked/answered, and explicit negatives.` }
  ];

  try {
    const response = await parseCompletion(messages, { maxTokens: 1000 });
    const text = response.choices[0]?.message?.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
  } catch (error) {
    console.error('[Mem0Memory] Extraction error:', error.message);
  }
  return null;
}

// ─────────────────────────────────────────────
// PHASE 2: SEMANTIC DEDUPLICATION + UPDATE
// ─────────────────────────────────────────────
async function updateMemoryStore(memory, newFacts) {
  for (const fact of newFacts) {
    if (!fact.text || fact.text.length < 5) continue;

    // Find semantically similar existing facts (simple text similarity)
    const similar = findSimilarFacts(memory.facts, fact.text);

    if (similar.length === 0) {
      // No similar facts → ADD
      memory.facts.push({
        text: fact.text,
        category: fact.category || 'meta',
        confidence: fact.confidence || 0.8,
        turnAdded: memory.turnCount,
      });
    } else {
      // Has similar facts → heuristic dedup (replaces LLM call — saves 1-3 LLM calls/turn)
      const top = similar[0];
      if (top.similarity > 0.85) {
        // Very high overlap — skip as duplicate (NOOP)
      } else if (top.similarity > 0.55) {
        // Moderate overlap — UPDATE: newer fact enriches existing
        if (top.index < memory.facts.length) {
          memory.facts[top.index] = {
            ...memory.facts[top.index],
            text: fact.text.length > memory.facts[top.index].text.length
              ? fact.text  // keep the more detailed version
              : memory.facts[top.index].text,
            confidence: Math.max(memory.facts[top.index].confidence, fact.confidence || 0.8),
            turnAdded: memory.turnCount,
          };
        }
      } else {
        // Low overlap — ADD as new distinct fact
        memory.facts.push({
          text: fact.text,
          category: fact.category || 'meta',
          confidence: fact.confidence || 0.8,
          turnAdded: memory.turnCount,
        });
      }
    }
  }
}

/**
 * Simple text similarity for finding related facts
 * (Production would use embeddings, but this is fast enough for in-memory)
 */
function findSimilarFacts(existingFacts, newFactText) {
  const newWords = new Set(newFactText.toLowerCase().split(/\s+/).filter(w => w.length > 3));
  const similar = [];

  existingFacts.forEach((existing, index) => {
    const existingWords = new Set(existing.text.toLowerCase().split(/\s+/).filter(w => w.length > 3));
    const intersection = [...newWords].filter(w => existingWords.has(w));
    const similarity = intersection.length / Math.max(newWords.size, existingWords.size);

    if (similarity > 0.4) {
      similar.push({ ...existing, index, similarity });
    }
  });

  return similar.sort((a, b) => b.similarity - a.similarity).slice(0, 3);
}

/**
 * LLM-based memory operation decision (mem0 update resolver)
 */
async function decideMemoryOperation(newFact, similarFacts) {
  // For high-similarity matches, use heuristic (avoid LLM call)
  if (similarFacts[0]?.similarity > 0.85) {
    // Very high overlap — likely duplicate
    return { operation: 'NOOP', targetIndex: similarFacts[0].index, reason: 'high similarity duplicate' };
  }

  // For moderate similarity, check if it's an enrichment
  const existingTexts = similarFacts.map((f, i) => `[${f.index}] ${f.text}`).join('\n');

  const messages = [
    { role: 'system', content: MEMORY_UPDATE_PROMPT },
    { role: 'user', content: `NEW FACT: "${newFact.text}"

EXISTING SIMILAR MEMORIES:
${existingTexts}

Decide the operation.` }
  ];

  try {
    const response = await parseCompletion(messages, { maxTokens: 200 });
    const text = response.choices[0]?.message?.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
  } catch (error) {
    console.error('[Mem0Memory] Update decision error:', error.message);
  }

  // Fallback: ADD if we can't decide
  return { operation: 'ADD', targetIndex: null, reason: 'fallback' };
}

// ─────────────────────────────────────────────
// PHASE 3: QUESTION TRACKING
// ─────────────────────────────────────────────
function trackQuestions(memory, extraction) {
  // Track questions asked by the bot
  if (extraction.questionsAskedByDoctor?.length > 0) {
    for (const q of extraction.questionsAskedByDoctor) {
      if (q && !memory.questionsAsked.some(existing =>
        existing.toLowerCase().includes(q.toLowerCase().substring(0, 20)) ||
        q.toLowerCase().includes(existing.toLowerCase().substring(0, 20))
      )) {
        memory.questionsAsked.push(q);
      }
    }
  }

  // Track answers with topic mapping
  if (extraction.questionsAnsweredByPatient?.length > 0) {
    for (const qa of extraction.questionsAnsweredByPatient) {
      if (qa.question && qa.answer) {
        const topic = classifyTopic(qa.question);
        memory.questionsAnswered[topic] = qa.answer;
        if (!memory.topicsDiscussed.includes(topic)) {
          memory.topicsDiscussed.push(topic);
        }
      }
    }
  }
}

/**
 * Classify a question into a clinical topic
 */
function classifyTopic(question) {
  const q = question.toLowerCase();
  if (q.includes('where') || q.includes('location') || q.includes('which part')) return 'symptom_location';
  if (q.includes('when') || q.includes('how long') || q.includes('start')) return 'symptom_onset';
  if (q.includes('scale') || q.includes('severe') || q.includes('bad') || q.includes('rate')) return 'symptom_severity';
  if (q.includes('constant') || q.includes('come and go') || q.includes('pattern')) return 'symptom_duration';
  if (q.includes('feel like') || q.includes('describe') || q.includes('throbbing') || q.includes('character')) return 'symptom_character';
  if (q.includes('worse') || q.includes('better') || q.includes('trigger') || q.includes('aggravat') || q.includes('reliev')) return 'symptom_modifiers';
  if (q.includes('medication') || q.includes('medicine') || q.includes('taking') || q.includes('drug')) return 'medications';
  if (q.includes('allerg')) return 'allergies';
  if (q.includes('family') || q.includes('parent') || q.includes('mother') || q.includes('father')) return 'family_history';
  if (q.includes('history') || q.includes('past') || q.includes('condition') || q.includes('previous')) return 'medical_history';
  if (q.includes('sleep') || q.includes('stress') || q.includes('work') || q.includes('exercise') || q.includes('diet')) return 'lifestyle';
  if (q.includes('age') || q.includes('gender') || q.includes('old')) return 'demographics';
  if (q.includes('fever') || q.includes('temperature') || q.includes('nausea') || q.includes('dizz')) return 'associated_symptoms';
  if (q.includes('other') || q.includes('anything else')) return 'additional_symptoms';
  return `topic_${question.substring(0, 30).replace(/\s+/g, '_').toLowerCase()}`;
}

// ─────────────────────────────────────────────
// PHASE 5: REBUILD STRUCTURED DATA FROM FACTS
// ─────────────────────────────────────────────
function rebuildStructuredData(memory) {
  // Reset structured fields
  const symptoms = [];
  const medicalHistory = [];
  const medications = [];
  const allergies = [];
  const familyHistory = [];
  const lifestyle = [];

  // Build a set of negated terms to filter phantom symptoms
  const negatedTerms = new Set();
  for (const neg of memory.negatives || []) {
    const lower = neg.toLowerCase().replace(/^no\s+/, '').replace(/^not\s+/, '').replace(/^none\s+/, '').trim();
    negatedTerms.add(lower);
  }

  for (const fact of memory.facts) {
    const text = fact.text.toLowerCase();

    // CRITICAL: Skip facts that are actually negatives
    if (isNegativeFact(text)) continue;

    switch (fact.category) {
      case 'symptom': {
        // Double-check: skip if the symptom text contains negation
        if (isNegativeFact(text)) break;
        // Skip scalar-field facts (duration:, severity:, etc.) — they are stored as 'meta' now
        // but guard against any legacy entries
        if (/^(duration|severity|character|location|pattern|aggravating|relieving):/.test(fact.text)) break;
        const symptomName = extractSymptomName(fact.text);
        if (symptomName) {
          const normalizedName = normalizeSymptomName(symptomName);
          // Skip if this symptom appears in negatives
          if (negatedTerms.has(normalizedName)) break;
          // Dedup against existing symptoms using normalized name
          let existing = symptoms.find(s => normalizeSymptomName(s.name) === normalizedName);
          if (!existing) {
            existing = { name: symptomName };
            symptoms.push(existing);
          }
          enrichSymptom(existing, fact.text);
        }
        break;
      }
      case 'history':
        if (!medicalHistory.includes(fact.text)) medicalHistory.push(fact.text);
        break;
      case 'medication': {
        // Clean medication text: strip "Patient takes/is taking" prefixes
        const cleanMed = fact.text
          .replace(/patient('s)?\s*(is\s*)?(currently\s*)?(taking|takes|on|uses?)\s*/i, '')
          .replace(/\s*(for\s+relief|for\s+pain|for\s+headache|for\s+fever)\s*$/i, '')
          .trim();
        if (cleanMed && !medications.some(m => m.toLowerCase() === cleanMed.toLowerCase())) {
          medications.push(cleanMed);
        }
        break;
      }
      case 'allergy':
        if (!allergies.some(a => a.toLowerCase() === fact.text.toLowerCase())) allergies.push(fact.text);
        break;
      case 'family':
        if (!familyHistory.some(f => f.toLowerCase() === fact.text.toLowerCase())) familyHistory.push(fact.text);
        break;
      case 'lifestyle':
      case 'social':
        if (!lifestyle.some(l => l.toLowerCase() === fact.text.toLowerCase())) lifestyle.push(fact.text);
        break;
      case 'demographic':
        if (text.includes('year') || text.includes('age') || text.includes('male') || text.includes('female')) {
          memory.ageGender = fact.text;
        }
        if (text.includes('name')) {
          memory.name = fact.text.replace(/patient('s)?\s*(name\s*(is)?)?/i, '').trim();
        }
        break;
    }
  }

  // Update chief complaint from first symptom if not set
  if (!memory.chiefComplaint && symptoms.length > 0) {
    memory.chiefComplaint = symptoms[0].name;
  }

  // Also check facts for chief complaint — ONLY set if not already established
  const chiefFact = memory.facts.find(f => f.text.toLowerCase().includes('chief') || f.text.toLowerCase().includes('main concern'));
  if (!memory.chiefComplaint && chiefFact) memory.chiefComplaint = chiefFact.text;

  // Set first symptom fact as chief complaint if still empty — use clean symptom name, not raw fact text
  if (!memory.chiefComplaint) {
    const firstSymptom = memory.facts.find(f => f.category === 'symptom' && !isNegativeFact(f.text.toLowerCase()));
    if (firstSymptom) memory.chiefComplaint = extractSymptomName(firstSymptom.text);
  }

  memory.symptoms = symptoms.length > 0 ? symptoms : memory.symptoms;
  memory.medicalHistory = medicalHistory.length > 0 ? medicalHistory : memory.medicalHistory;
  memory.medications = medications.length > 0 ? medications : memory.medications;
  memory.allergies = allergies.length > 0 ? allergies : memory.allergies;
  memory.familyHistory = familyHistory.length > 0 ? familyHistory : memory.familyHistory;
  memory.lifestyle = lifestyle.length > 0 ? lifestyle : memory.lifestyle;
}

/**
 * Detect if a fact text is actually a negative/denial
 */
function isNegativeFact(text) {
  const lower = text.toLowerCase().trim();
  return (
    lower.startsWith('no ') ||
    lower.startsWith('not ') ||
    lower.startsWith('none') ||
    lower.startsWith('patient denies') ||
    lower.startsWith('patient has no') ||
    lower.startsWith('patient does not') ||
    lower.includes('denies ') ||
    lower.includes('no history') ||
    lower.includes('no family') ||
    lower.includes('has no ')
  );
}

function extractSymptomName(factText) {
  const text = factText.toLowerCase();
  const symptoms = ['headache', 'fatigue', 'tiredness', 'exhaustion', 'pain', 'nausea',
    'dizziness', 'fever', 'cough', 'insomnia', 'restlessness', 'weight gain', 'weight loss',
    'swelling', 'rash', 'shortness of breath', 'chest pain', 'vomiting', 'diarrhea',
    'constipation', 'anxiety', 'depression', 'numbness', 'tingling', 'cold intolerance',
    'dry skin', 'irregular periods', 'palpitations', 'back pain', 'joint pain', 'sore throat',
    'congestion', 'runny nose', 'muscle ache', 'blurred vision'];

  for (const s of symptoms) {
    if (text.includes(s)) return s;
  }
  // Fallback: return first few words, stripping common verbal prefixes
  return factText
    .replace(/patient('s)?\s*(has|is experiencing|complains of|reports|presents with|suffers from)?\s*/i, '')
    .replace(/^(has|is experiencing|reports|presents with|suffers from)\s+/i, '')
    .trim()
    .substring(0, 40);
}

/**
 * Normalize symptom name variants to a canonical form for deduplication
 */
function normalizeSymptomName(name) {
  const n = name.toLowerCase().trim();
  // Common spelling/phrasing variants
  if (/runn(ing|y)\s*nose|nasal\s*(congestion|discharge)|rhinorrh/.test(n)) return 'runny nose';
  if (/sore\s*throat|throat\s*pain/.test(n)) return 'sore throat';
  if (/short(ness)?\s*of\s*breath|sob|breath(less)?/.test(n)) return 'shortness of breath';
  if (/chest\s*pain|chest\s*tight/.test(n)) return 'chest pain';
  if (/back\s*pain|back\s*ache/.test(n)) return 'back pain';
  if (/head\s*ache|migraine/.test(n)) return 'headache';
  if (/fatigue|tired|exhaustion|lethargy/.test(n)) return 'fatigue';
  if (/dizz(y|iness)|vertigo/.test(n)) return 'dizziness';
  if (/nausea|nauseated/.test(n)) return 'nausea';
  if (/fever|high\s*temp|pyrexia/.test(n)) return 'fever';
  if (/cough(ing)?/.test(n)) return 'cough';
  if (/joint\s*pain|arthralgia/.test(n)) return 'joint pain';
  if (/muscle\s*(pain|ache)|myalgia/.test(n)) return 'muscle ache';
  if (/insomni|sleep\s*(problem|issue|trouble)/.test(n)) return 'insomnia';
  if (/anxiet|anxious|worry/.test(n)) return 'anxiety';
  return n;
}

function enrichSymptom(symptom, factText) {
  const text = factText.toLowerCase();
  if (text.includes('start') || text.includes('ago') || text.includes('since') || text.includes('days') || text.includes('weeks') || text.includes('months')) {
    symptom.onset = factText;
  }
  if (text.includes('/10') || text.includes('severe') || text.includes('mild') || text.includes('moderate') || text.match(/\b[0-9]+\b.*scale/)) {
    symptom.severity = factText;
  }
  if (text.includes('throbbing') || text.includes('sharp') || text.includes('dull') || text.includes('burning') || text.includes('aching') || text.includes('pressure')) {
    symptom.character = factText;
  }
  if (text.includes('constant') || text.includes('comes and goes') || text.includes('intermittent') || text.includes('on-and-off')) {
    symptom.pattern = factText;
  }
  if (text.includes('forehead') || text.includes('temple') || text.includes('back of') || text.includes('left') || text.includes('right') || text.includes('chest') || text.includes('abdomen')) {
    symptom.location = factText;
  }
  if (text.includes('worse') || text.includes('aggravat') || text.includes('trigger')) {
    symptom.aggravating = factText;
  }
  if (text.includes('better') || text.includes('reliev') || text.includes('helps') || text.includes('sleep')) {
    symptom.relieving = factText;
  }
}

// ─────────────────────────────────────────────
// ADAPTIVE COMPLETENESS SCORING
// ─────────────────────────────────────────────
function calculateCompleteness(memory) {
  let score = 0;

  // Chief complaint (0.12)
  if (memory.chiefComplaint) score += 0.12;

  // Has any symptoms (0.10)
  if (memory.symptoms.length > 0 || memory.facts.some(f => f.category === 'symptom')) score += 0.10;

  // Primary symptom OLDCARTS (0.18) — only score the main symptom
  if (memory.symptoms.length > 0) {
    const primary = memory.symptoms[0];
    const fields = ['onset', 'severity', 'character', 'pattern', 'location', 'aggravating', 'relieving'];
    let filled = 0;
    for (const field of fields) {
      if (primary[field]) filled++;
    }
    score += 0.18 * (filled / fields.length);
  }

  // Secondary symptoms (0.08) — just having them named is enough
  if (memory.symptoms.length >= 2) score += 0.04;
  if (memory.symptoms.length >= 3) score += 0.04;

  // Medical history — "none" counts as complete (0.12)
  if (memory.medicalHistory.length > 0 ||
      memory.negatives.some(n => n.toLowerCase().includes('history') || n.toLowerCase().includes('condition')) ||
      memory.topicsDiscussed.includes('medical_history')) {
    score += 0.12;
  }

  // Medications — "none" or named (0.10)
  if (memory.medications.length > 0 ||
      memory.negatives.some(n => n.toLowerCase().includes('medication') || n.toLowerCase().includes('medicine')) ||
      memory.topicsDiscussed.includes('medications')) {
    score += 0.10;
  }

  // Allergies — "none" counts (0.08)
  if (memory.allergies.length > 0 ||
      memory.negatives.some(n => n.toLowerCase().includes('allerg')) ||
      memory.topicsDiscussed.includes('allergies')) {
    score += 0.08;
  }

  // Family history — "none" counts (0.10)
  if (memory.familyHistory.length > 0 ||
      memory.negatives.some(n => n.toLowerCase().includes('family')) ||
      memory.topicsDiscussed.includes('family_history')) {
    score += 0.10;
  }

  // Social/lifestyle (0.06)
  if (memory.lifestyle.length > 0 ||
      Object.values(memory.socialHistory || {}).some(v => v) ||
      memory.topicsDiscussed.includes('lifestyle')) {
    score += 0.06;
  }

  // Sufficient turns (0.06)
  if (memory.turnCount >= 4) score += 0.03;
  if (memory.turnCount >= 6) score += 0.03;

  return Math.min(1, score);
}

// ─────────────────────────────────────────────
// REPORT READINESS (pd_chat blended approach)
// ─────────────────────────────────────────────

/**
 * Checklist score: 0–1 based on clinical domains covered.
 * Mirrors pd_chat's compute_checklist_score.
 */
export function computeChecklistScore(memory) {
  const hasDuration = memory.facts?.some(f =>
    f.category === 'symptom' && /\b(days?|weeks?|months?|years?|since|ago|started|began)\b/i.test(f.text)
  ) || memory.topicsDiscussed.includes('symptom_onset');

  const hasSeverity = memory.facts?.some(f =>
    /\b(severe|mild|moderate|\/10|\bscale\b|severity)\b/i.test(f.text)
  ) || memory.topicsDiscussed.includes('symptom_severity');

  const checks = [
    !!memory.chiefComplaint,                                               // Chief complaint
    memory.symptoms.length >= 1,                                           // At least one symptom
    hasDuration,                                                           // Duration
    hasSeverity,                                                           // Severity
    memory.medications.length > 0 ||
      memory.negatives.some(n => /medication|medicine|drug/i.test(n)) ||
      memory.topicsDiscussed.includes('medications'),                      // Medications asked
    memory.medicalHistory.length > 0 ||
      memory.negatives.some(n => /history|condition/i.test(n)) ||
      memory.topicsDiscussed.includes('medical_history'),                  // Medical history
    memory.familyHistory.length > 0 ||
      memory.negatives.some(n => /family/i.test(n)) ||
      memory.topicsDiscussed.includes('family_history'),                   // Family history
    memory.allergies.length > 0 ||
      memory.negatives.some(n => /allerg/i.test(n)) ||
      memory.topicsDiscussed.includes('allergies'),                        // Allergies
  ];

  return checks.filter(Boolean).length / checks.length;
}

/**
 * Report is ready when the blended score (30% LLM + 70% checklist) >= 0.70
 * AND at least 10 turns have occurred (ensures 10+ meaningful exchanges).
 * Mirrors pd_chat's is_report_ready.
 *
 * Weights favour checklist because the LLM self-score is often conservative
 * (consistently ~0.30 regardless of actual completeness). With a perfect
 * checklist (1.0) and stuck LLM (0.30):
 *   0.3 * 0.30 + 0.7 * 1.0 = 0.79 >= 0.70  ✓ triggers correctly
 */
export function isReportReady(memory) {
  if (!memory.chiefComplaint) return false;
  if (memory.turnCount < 10) return false;  // Require at least 10 exchanges
  // Accept symptom facts as a fallback if the structured symptoms array was cleared
  // (e.g., by the memory firewall on an early-message symptom in a long conversation)
  const hasSymptomEvidence = memory.symptoms.length > 0 ||
    (memory.facts || []).some(f => f.category === 'symptom');
  if (!hasSymptomEvidence) return false;

  const checklistScore = computeChecklistScore(memory);
  const llmScore = memory.llmReadinessScore || 0;
  const blended = 0.3 * llmScore + 0.7 * checklistScore;

  // Primary threshold: blended >= 0.70
  if (blended >= 0.70) return true;

  // Fallback: most checklist boxes ticked and many turns
  if (checklistScore >= 0.875 && memory.turnCount >= 14) return true;

  // Secondary: strong LLM confidence + mostly complete checklist
  if (llmScore >= 0.75 && checklistScore >= 0.625 && memory.turnCount >= 12) return true;

  return false;
}

// ─────────────────────────────────────────────
// MISSING INFO (for evidence agent's question recommendations)
// ─────────────────────────────────────────────
export function getMissingInfo(memory) {
  const missing = [];

  if (!memory.chiefComplaint) missing.push('main concern');

  if (memory.symptoms.length > 0) {
    const primary = memory.symptoms[0];
    if (!primary.onset && !memory.topicsDiscussed.includes('symptom_onset')) missing.push('when symptoms started');
    if (!primary.severity && !memory.topicsDiscussed.includes('symptom_severity')) missing.push('severity level');
    if (!primary.character && !memory.topicsDiscussed.includes('symptom_character')) missing.push('what it feels like');
    if (!primary.pattern && !memory.topicsDiscussed.includes('symptom_duration')) missing.push('pattern (constant vs intermittent)');
    if (!primary.location && !memory.topicsDiscussed.includes('symptom_location')) missing.push('location');
    if (!primary.aggravating && !primary.relieving && !memory.topicsDiscussed.includes('symptom_modifiers')) missing.push('what makes it better or worse');
  } else {
    missing.push('specific symptoms');
  }

  if (memory.medicalHistory.length === 0 && !memory.topicsDiscussed.includes('medical_history') &&
      !memory.negatives.some(n => n.toLowerCase().includes('history'))) {
    missing.push('medical history');
  }
  if (memory.medications.length === 0 && !memory.topicsDiscussed.includes('medications') &&
      !memory.negatives.some(n => n.toLowerCase().includes('medication'))) {
    missing.push('current medications');
  }
  if (memory.familyHistory.length === 0 && !memory.topicsDiscussed.includes('family_history') &&
      !memory.negatives.some(n => n.toLowerCase().includes('family'))) {
    missing.push('family medical history');
  }

  return missing;
}

// ─────────────────────────────────────────────
// MERGE DOCTOR TURN OUTPUT INTO MEMORY
// (pd_chat's merge_turn_output equivalent)
// ─────────────────────────────────────────────

/**
 * Merge a DoctorTurnOutput's memory_updates and readiness_score into the session memory.
 * Called in route.js after generateConversationalResponse returns.
 * @param {string} patientMessage - The raw patient message for contamination checks
 */
export function mergeDoctorTurnToMemory(memory, doctorOutput, patientMessage = '') {
  const updates = doctorOutput.memory_updates || {};
  const patientLower = patientMessage.toLowerCase();

  if (updates.chief_complaint && !memory.chiefComplaint) {
    memory.chiefComplaint = updates.chief_complaint;
  }

  // Append new symptoms — only if patient message contains a related word (anti-contamination)
  for (const sym of updates.symptoms || []) {
    if (!sym) continue;
    const symWords = sym.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    const patientMentioned = symWords.some(w => patientLower.includes(w));
    // Accept if patient mentioned it, or if it's a short single word (harder to validate)
    if (patientMentioned || sym.split(' ').length === 1) {
      if (!memory.symptoms.some(s => s.name.toLowerCase() === sym.toLowerCase())) {
        memory.symptoms.push({ name: sym });
      }
    }
  }

  // Append new medications — ONLY if patient explicitly mentioned the drug name
  for (const med of updates.medications || []) {
    if (!med) continue;
    const medLower = med.toLowerCase().replace(/\s+/g, ' ').trim();
    // Check if the patient's message contains the medication name (any word match)
    const medWords = medLower.split(/\s+/).filter(w => w.length > 2);
    const patientMentionedMed = medWords.some(w => patientLower.includes(w));
    if (!patientMentionedMed) {
      // Check conversation facts — maybe patient mentioned it in a previous turn
      const inFacts = memory.facts?.some(f =>
        f.category === 'medication' && f.text.toLowerCase().includes(medWords[0])
      );
      if (!inFacts) continue; // Skip — not mentioned by patient, likely RAG contamination
    }
    if (!memory.medications.some(m => m.toLowerCase() === medLower)) {
      memory.medications.push(med);
    }
  }

  // Append new allergies (dedup)
  for (const allergy of updates.allergies || []) {
    if (allergy && !memory.allergies.some(a => a.toLowerCase() === allergy.toLowerCase())) {
      memory.allergies.push(allergy);
    }
  }

  // Append new medical history (dedup)
  for (const item of updates.medical_history || []) {
    if (item && !memory.medicalHistory.some(h => h.toLowerCase() === item.toLowerCase())) {
      memory.medicalHistory.push(item);
    }
  }

  // Append new family history (dedup)
  for (const item of updates.family_history || []) {
    if (item && !memory.familyHistory.some(h => h.toLowerCase() === item.toLowerCase())) {
      memory.familyHistory.push(item);
    }
  }

  // Scalar fields — always replace existing value (patient corrections must win)
  const factFields = ['duration', 'severity', 'character', 'location', 'pattern', 'aggravating', 'relieving'];
  for (const field of factFields) {
    if (updates[field]) {
      // Use category 'meta' so these never get rebuilt as named symptoms
      const factText = `${field}: ${updates[field]}`;
      const existingIdx = memory.facts.findIndex(f => f.text.startsWith(`${field}:`));
      if (existingIdx >= 0) {
        // Replace: patient may have corrected ("sorry, it's upper abdomen not vaginal area")
        memory.facts[existingIdx] = {
          text: factText,
          category: 'meta',
          confidence: 0.9,
          turnAdded: memory.turnCount,
        };
      } else {
        memory.facts.push({
          text: factText,
          category: 'meta',
          confidence: 0.9,
          turnAdded: memory.turnCount,
        });
      }
    }
  }

  if (updates.social_history) {
    memory.socialHistory = { ...memory.socialHistory, summary: updates.social_history };
  }

  // Track topics from doctor turn — normalize short names to checklist-compatible names
  // Doctor JSON returns e.g. "onset" but computeChecklistScore checks "symptom_onset"
  const TOPIC_NORM = {
    onset: 'symptom_onset', duration: 'symptom_onset',
    severity: 'symptom_severity',
    character: 'symptom_character', quality: 'symptom_character',
    location: 'symptom_location',
    pattern: 'symptom_duration', timing: 'symptom_duration',
    aggravating: 'symptom_modifiers', relieving: 'symptom_modifiers', modifiers: 'symptom_modifiers',
    medications: 'medications', meds_allergies: 'medications',
    allergies: 'allergies', allergy: 'allergies',
    medical_history: 'medical_history', history: 'medical_history', pmh: 'medical_history',
    family_history: 'family_history', family: 'family_history',
    social_history: 'lifestyle', lifestyle: 'lifestyle', social: 'lifestyle',
    associated_symptoms: 'associated_symptoms', red_flags: 'associated_symptoms',
  };
  for (const topic of doctorOutput.topics_addressed || []) {
    if (!topic) continue;
    const normalized = TOPIC_NORM[topic.toLowerCase()] || topic;
    if (!memory.topicsDiscussed.includes(normalized)) {
      memory.topicsDiscussed.push(normalized);
    }
    // Also keep original if different, so nothing is lost
    if (normalized !== topic && !memory.topicsDiscussed.includes(topic)) {
      memory.topicsDiscussed.push(topic);
    }
  }

  // Track questions asked
  if (doctorOutput.follow_up_question) {
    const q = doctorOutput.follow_up_question;
    if (!memory.questionsAsked.some(existing =>
      existing.toLowerCase().includes(q.toLowerCase().substring(0, 20))
    )) {
      memory.questionsAsked.push(q);
    }
  }

  // Update LLM readiness score — take the max (never go backward)
  if (typeof doctorOutput.readiness_score === 'number') {
    memory.llmReadinessScore = Math.max(memory.llmReadinessScore || 0, doctorOutput.readiness_score);
  }

  // Blend score for the completeness bar displayed in UI (matches isReportReady formula)
  const checklistScore = computeChecklistScore(memory);
  memory.informationCompleteness = Math.min(1,
    0.3 * (memory.llmReadinessScore || 0) + 0.7 * checklistScore
  );

  memory.lastUpdated = Date.now();
}

/**
 * Get already-discussed topics formatted for the conversational agent
 */
export function getDiscussedSummary(memory) {
  const discussed = [];

  for (const [topic, answer] of Object.entries(memory.questionsAnswered || {})) {
    discussed.push(`- ${topic.replace(/_/g, ' ')}: ${answer}`);
  }

  // Add fact-derived topics
  for (const fact of memory.facts) {
    if (fact.category === 'symptom' && !discussed.some(d => d.includes(fact.text.substring(0, 20)))) {
      discussed.push(`- ${fact.text}`);
    }
  }

  return discussed.slice(0, 15).join('\n');
}
