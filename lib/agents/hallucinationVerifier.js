/**
 * Post-generation Hallucination Verifier
 * Checks AI responses against retrieved context for unsupported medical claims.
 * Inspired by RAGTruth framework (rag_dataset.md §2.10 + §8).
 */
import { parseCompletion } from '../azure/client.js';

const VERIFIER_PROMPT = `You are a medical hallucination detector. Determine if an AI health assistant's response contains specific medical claims NOT supported by the provided source context.

Return ONLY valid JSON (no markdown):
{
  "verdict": "GROUNDED" | "PARTIAL" | "HALLUCINATED",
  "confidence": 0.0-1.0,
  "unsupportedClaims": ["exact claim not found in any source"],
  "suggestion": "one-line fix if HALLUCINATED, else empty string"
}

VERDICTS:
- GROUNDED: Every specific medical claim (drug name, dosage, diagnostic criteria, treatment protocol) is traceable to a provided source
- PARTIAL: Mostly grounded; minor additions are safe general advice only
- HALLUCINATED: At least one specific clinical claim (drug, dosage, diagnosis, test) NOT in any source

NEVER flag as unsupported:
- "See a doctor / consult a physician"
- "Stay hydrated / drink water / get rest"
- "Monitor your symptoms"
- Empathy statements, general lifestyle advice
- Asking a follow-up question

ONLY flag concrete clinical specifics (e.g., "Take 500mg X twice daily" when no source mentions that drug).`;

/**
 * Verify an AI response against retrieved context.
 * Returns null if verification is skipped (no context, very short response).
 */
export async function verifyResponse(aiResponse, retrievedContext, memory) {
  if (!retrievedContext || retrievedContext.length === 0) return null;
  if (!aiResponse || aiResponse.length < 80) return null;

  const contextStr = retrievedContext.slice(0, 5).map((c, i) =>
    `[Source ${i + 1}]: ${c.text.substring(0, 400)}`
  ).join('\n\n');

  const messages = [
    { role: 'system', content: VERIFIER_PROMPT },
    { role: 'user', content: `## AI Response to Verify:
"${aiResponse.substring(0, 1200)}"

## Retrieved Medical Sources (the ONLY valid basis for specific clinical claims):
${contextStr}

## Patient context: ${memory?.chiefComplaint || 'general health query'}

Verify and return JSON only.` },
  ];

  try {
    const result = await parseCompletion(messages, { maxTokens: 350 });
    const text = result.choices[0]?.message?.content || '';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) return JSON.parse(jsonMatch[0]);
  } catch (e) {
    console.error('[HallucinationVerifier]', e.message);
  }
  return null;
}

/**
 * Append a soft disclaimer if a response fails verification.
 * Only adds text for HALLUCINATED verdict with specific unsupported claims.
 */
export function applyVerificationResult(response, result) {
  if (!result || result.verdict !== 'HALLUCINATED' || !result.unsupportedClaims?.length) {
    return response;
  }
  return response + '\n\n*Some specific details above may not be fully confirmed by my sources — please verify with your doctor before acting on them.*';
}
