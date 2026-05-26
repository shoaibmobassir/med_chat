/**
 * Evidence Reasoning Agent — Background RAG-grounded medical reasoning
 * Produces a structured evidence brief that grounds the conversational agent
 * Prevents hallucination by constraining advice to RAG-retrieved knowledge
 *
 * Inspired by MedAgent-Pro (disease-level guidelines) + MedExAgent (POMDP questioning)
 */
import { parseCompletion } from '../azure/client.js';
import { getMissingInfo } from './conversationMemory.js';

const EVIDENCE_PROMPT = `You are a medical evidence reasoning system. Your role is to analyze retrieved medical knowledge and patient information to produce a STRUCTURED EVIDENCE BRIEF.

You must ONLY use the provided medical knowledge sources. NEVER fabricate medical information.

Return ONLY valid JSON:
{
  "relevantConditions": [
    {"name": "condition", "likelihood": "high|moderate|low", "supporting": ["evidence from sources"]}
  ],
  "groundedAdvice": [
    {"advice": "specific advice grounded in sources", "source": "which source supports this"}
  ],
  "redFlags": ["any concerning symptoms that need urgent attention"],
  "recommendedQuestions": [
    {"question": "what to ask next", "reason": "why this matters clinically", "topic": "OLDCARTS category"}
  ],
  "drugInfo": [
    {"drug": "name", "info": "facts from sources only", "warnings": "from sources"}
  ],
  "unsafeToSay": ["things the bot should NOT claim without doctor consultation"]
}

STRICT RULES:
1. ONLY include conditions/advice supported by the provided medical knowledge
2. If medical knowledge doesn't cover the topic, say so explicitly in groundedAdvice
3. For drugs: carefully read ALL provided sources. If ANY source mentions the drug (even by brand name like Dolo, Calpol, Tylenol, Panadol), extract and include ALL relevant information from that source in drugInfo. Only say "No information available" if genuinely no source mentions it.
4. Red flags: Only flag symptoms that sources identify as urgent/dangerous
5. recommendedQuestions: Generate questions the bot should ask NEXT, with clinical reasoning
6. unsafeToSay: List any claims that would be unsafe without physician verification
7. When the patient asks about a specific drug/medication, prioritize extracting drug information from sources over condition analysis`;

/**
 * Generate a structured evidence brief from RAG context + patient memory
 * @param {Array} retrievedContext - Chunks from hybrid retriever (empty if INCORRECT gate)
 * @param {object} memory - Current patient memory
 * @param {string} userMessage - Current user message
 * @param {string} ragStatus - 'CORRECT' | 'AMBIGUOUS' | 'INCORRECT' | 'UNKNOWN'
 */
export async function generateEvidenceBrief(retrievedContext, memory, userMessage, ragStatus = 'UNKNOWN') {
  // Format retrieved RAG context
  const contextStr = retrievedContext.length > 0
    ? retrievedContext.map((c, i) =>
        `[Source ${i + 1} - ${c.metadata?.source || 'Medical KB'}]: ${c.text}`
      ).join('\n\n')
    : ragStatus === 'INCORRECT'
      ? 'CRAG gate: retrieval confidence too low. No sources passed. Respond with safe general wellness advice only — do NOT make specific clinical claims.'
      : 'No medical knowledge retrieved for this query.';

  // Patient summary
  const patientSummary = memory.symptoms.length > 0
    ? `Chief Complaint: ${memory.chiefComplaint || 'Not identified'}
Symptoms: ${memory.symptoms.map(s => `${s.name}${s.severity ? ` (${s.severity})` : ''}${s.onset ? ` since ${s.onset}` : ''}`).join(', ')}
Medical History: ${memory.medicalHistory.join(', ') || 'Not discussed'}
Medications: ${memory.medications.join(', ') || 'Not discussed'}
Family History: ${memory.familyHistory.join(', ') || 'Not discussed'}
Key Facts: ${memory.facts.slice(-8).map(f => f.text).join('; ')}`
    : 'New patient, no data yet.';

  // What info is still needed
  const missingInfo = getMissingInfo(memory);
  const alreadyDiscussed = memory.topicsDiscussed.join(', ');

  const messages = [
    { role: 'system', content: EVIDENCE_PROMPT },
    { role: 'user', content: `## Patient's Current Message
"${userMessage}"

## Patient Summary
${patientSummary}

## Retrieved Medical Knowledge (ONLY use these sources)
${contextStr}

## Already Discussed Topics (DO NOT recommend questions about these)
${alreadyDiscussed || 'None yet'}

## Still Missing Information
${missingInfo.join(', ') || 'Sufficient information gathered'}

Generate the evidence brief.` }
  ];

  try {
    const response = await parseCompletion(messages, { maxTokens: 1200 });
    const text = response.choices[0]?.message?.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);

    if (jsonMatch) {
      const brief = JSON.parse(jsonMatch[0]);
      return {
        success: true,
        ...brief,
      };
    }
  } catch (error) {
    console.error('[EvidenceAgent] Error:', error.message);
  }

  // Fallback: empty brief (bot will still work, just without grounding)
  return {
    success: false,
    relevantConditions: [],
    groundedAdvice: [],
    redFlags: [],
    recommendedQuestions: missingInfo.map(m => ({ question: m, reason: 'standard clinical gathering', topic: 'general' })),
    drugInfo: [],
    unsafeToSay: ['Do not prescribe medications', 'Do not give specific dosages'],
  };
}

/**
 * Format evidence brief for injection into conversational agent's context
 * @param {object} brief - Evidence brief from generateEvidenceBrief
 * @param {string} [patientMessage] - The patient's message, used to filter drug info
 */
export function formatEvidenceBrief(brief, patientMessage = '') {
  if (!brief || !brief.success) {
    return `\n## Medical Evidence
No specific medical evidence retrieved. Provide general wellness advice only. Do NOT make specific medical claims.`;
  }

  let formatted = '\n## Medical Evidence (for your reference — present naturally, NO citations)';

  // Grounded advice
  if (brief.groundedAdvice?.length > 0) {
    formatted += '\n\n**Safe to discuss:**';
    for (const advice of brief.groundedAdvice.slice(0, 4)) {
      formatted += `\n- ${advice.advice}`;
    }
  }

  // Relevant conditions (for internal reasoning, not to diagnose)
  if (brief.relevantConditions?.length > 0) {
    formatted += '\n\n**Possible conditions (DO NOT diagnose, use "your doctor may want to check for..."):**';
    for (const cond of brief.relevantConditions.slice(0, 3)) {
      formatted += `\n- ${cond.name} (${cond.likelihood}): ${cond.supporting?.join(', ') || ''}`;
    }
  }

  // Drug info — ONLY include if patient explicitly mentioned the drug in their message
  // This prevents RAG drug chunks from contaminating the doctor's memory_updates
  const patientLower = patientMessage.toLowerCase();
  const relevantDrugs = (brief.drugInfo || []).filter(d => {
    const drugWords = d.drug.toLowerCase().split(/\s+/).filter(w => w.length > 2);
    return drugWords.some(w => patientLower.includes(w));
  });
  if (relevantDrugs.length > 0) {
    formatted += '\n\n**Drug information from medical database (patient mentioned this drug):**';
    for (const drug of relevantDrugs) {
      formatted += `\n- ${drug.drug}: ${drug.info}${drug.warnings ? ` ⚠️ ${drug.warnings}` : ''}`;
    }
  }

  // Red flags
  if (brief.redFlags?.length > 0) {
    formatted += '\n\n**⚠️ Red flags to address:**';
    for (const flag of brief.redFlags) {
      formatted += `\n- ${flag}`;
    }
  }

  // Questions to ask
  if (brief.recommendedQuestions?.length > 0) {
    formatted += '\n\n**Next questions to ask (pick 1-2, rephrase naturally, DO NOT ask if already discussed):**';
    for (const q of brief.recommendedQuestions.slice(0, 3)) {
      formatted += `\n- ${q.question} — Reason: ${q.reason}`;
    }
  }

  // Unsafe claims
  if (brief.unsafeToSay?.length > 0) {
    formatted += '\n\n**DO NOT say these things:**';
    for (const unsafe of brief.unsafeToSay) {
      formatted += `\n- ❌ ${unsafe}`;
    }
  }

  return formatted;
}
