// Increase route timeout — report generation can take 30-50s on slower Azure models
export const maxDuration = 120;

/**
 * MedChat v3 API Route
 * Safety → RAG → Doctor Turn (JSON) → merge memory → verify → auto-report
 *
 * Doctor agent returns structured JSON per turn:
 *   { reply, readiness_score, memory_updates, urgency, topics_addressed }
 * Memory is updated via mergeDoctorTurnToMemory (blended LLM + checklist scoring).
 * Report auto-triggers when blended readiness >= 0.85 AND turns >= 10.
 */
import { NextResponse } from 'next/server';
import { checkInputSafety, stripPII } from '../../../lib/safety/guardrails.js';
import { generateConversationalResponse } from '../../../lib/agents/conversationalAgent.js';
import {
  extractMemory,
  createEmptyMemory,
  isReportReady,
  mergeDoctorTurnToMemory,
} from '../../../lib/agents/conversationMemory.js';
import { generateEvidenceBrief, formatEvidenceBrief } from '../../../lib/agents/evidenceAgent.js';
import { generateReport, generateHandoffMessage } from '../../../lib/agents/reportAgent.js';
import { hybridRetrieve } from '../../../lib/rag/hybridRetriever.js';
import { getVectorStore } from '../../../lib/rag/vectorStore.js';
import { getBM25 } from '../../../lib/rag/bm25.js';
import { embedBatch } from '../../../lib/azure/embeddings.js';
import { initializeKnowledgeBase } from '../../../lib/rag/seedData.js';
import { verifyResponse, applyVerificationResult } from '../../../lib/agents/hallucinationVerifier.js';

let kbInitPromise = null;

async function ensureKnowledgeBase() {
  if (!kbInitPromise) {
    kbInitPromise = initializeKnowledgeBase(getVectorStore(), getBM25(), embedBatch);
  }
  return kbInitPromise;
}

export async function POST(request) {
  try {
    const { message, conversationHistory = [], memory: clientMemory } = await request.json();

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }

    // Step 1: Safety Gate
    const safetyCheck = checkInputSafety(message);
    if (!safetyCheck.safe) {
      return new Response(
        createSSEStream([{ type: 'complete', content: safetyCheck.message, metadata: { safetyType: safetyCheck.type } }]),
        { headers: sseHeaders() }
      );
    }

    // Step 2: PII Strip
    const { cleaned: cleanMessage } = stripPII(message);

    // Step 3: Init KB
    await ensureKnowledgeBase();

    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        const send = (data) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        };

        // Guarantee 'done' is always sent — prevents stream hanging
        let doneSent = false;
        const sendDone = () => {
          if (!doneSent) {
            doneSent = true;
            send({ type: 'done' });
          }
        };

        try {
          send({ type: 'stage', label: '' });

          const currentMemory = clientMemory || createEmptyMemory();
          // Client sends messages.slice(-11) (without new msg); we add cleanMessage here.
          const fullHistory = [...conversationHistory, { role: 'user', content: cleanMessage }];

          // Step 4: RAG Retrieval (non-blocking — errors fall back gracefully)
          let retrievedContext = [];
          let ragStatus = 'UNKNOWN';
          try {
            const retrieval = await hybridRetrieve(cleanMessage, { topK: 8 });
            retrievedContext = retrieval.results || [];
            ragStatus = retrieval.status || 'UNKNOWN';
          } catch (err) {
            console.error('[ChatAPI] RAG error (non-fatal):', err.message);
          }

          // Step 5: Evidence brief for clinical grounding
          // Skip on turns 1-2 (just establishing chief complaint — RAG not useful yet)
          // and when RAG returned no CORRECT-status results (saves 2-3s LLM call)
          const turnCount = (currentMemory.turnCount || 0);
          const shouldRunEvidenceBrief = turnCount >= 2 && retrievedContext.length > 0 && ragStatus !== 'INCORRECT';
          let formattedEvidence = '';
          if (shouldRunEvidenceBrief) {
            const evidenceBrief = await generateEvidenceBrief(
              retrievedContext, currentMemory, cleanMessage, ragStatus
            ).catch(err => {
              console.error('[ChatAPI] Evidence brief error (non-fatal):', err.message);
              return { success: false, relevantConditions: [], groundedAdvice: [], redFlags: [], recommendedQuestions: [], drugInfo: [], unsafeToSay: [] };
            });
            formattedEvidence = formatEvidenceBrief(evidenceBrief, cleanMessage);
          }

          // Step 6: Doctor turn — structured JSON response
          // Returns { reply, readiness_score, memory_updates, urgency, topics_addressed, follow_up_question }
          const doctorOutput = await generateConversationalResponse(
            cleanMessage, conversationHistory, currentMemory, formattedEvidence
          );

          // Step 6b: Emergency override — if doctor assessed urgency=emergency, hard-stop
          // This catches clinical presentations the pattern gate missed (e.g. "chest pain" alone)
          if (doctorOutput.urgency === 'emergency') {
            send({ type: 'complete', content: `**Based on what you have described, this requires immediate emergency care.**

Please call emergency services (112 / 911) or go to your nearest Emergency Room immediately. Do not wait for an online consultation.

If you are in India: **112** (national emergency) or the nearest government hospital emergency department.

I am an AI assistant and this situation is beyond what I can safely advise on. Please seek emergency help now.` });
            send({ type: 'memory', data: { ...currentMemory, urgency: 'emergency' } });
            return; // stop pipeline
          }

          // Step 7: LATENCY OPTIMIZATION — send reply to client immediately after doctor turn,
          // then do memory extraction + verification in the remaining stream window.
          // This moves ~5-8s of LLM work off the critical path the user waits for.
          send({ type: 'complete', content: doctorOutput.reply });

          // Step 8: Memory update (runs after reply is sent — client already has the response)
          const updatedMemory = JSON.parse(JSON.stringify(currentMemory));
          updatedMemory.turnCount = (currentMemory.turnCount || 0) + 1;

          const [, memoryAfterExtraction] = await Promise.allSettled([
            Promise.resolve(),
            extractMemory(updatedMemory, conversationHistory),
          ]);
          const finalMemory = memoryAfterExtraction.status === 'fulfilled'
            ? memoryAfterExtraction.value
            : updatedMemory;

          mergeDoctorTurnToMemory(finalMemory, doctorOutput, cleanMessage);

          // Step 8b: Programmatic memory firewall — remove any medications/symptoms that
          // the patient never mentioned in any message (LLM prompt rules alone are unreliable)
          const allPatientText = fullHistory
            .filter(m => m.role === 'user')
            .map(m => m.content.toLowerCase())
            .join(' ');

          // Strip medications not mentioned by the patient at all
          finalMemory.medications = (finalMemory.medications || []).filter(med => {
            const words = med.toLowerCase().split(/\s+/).filter(w => w.length > 2);
            return words.some(w => allPatientText.includes(w));
          });

          // Strip medication facts not mentioned by patient
          finalMemory.facts = (finalMemory.facts || []).filter(f => {
            if (f.category !== 'medication') return true;
            const words = f.text.toLowerCase().split(/\s+/).filter(w => w.length > 2);
            return words.some(w => allPatientText.includes(w));
          });

          // Strip symptoms not mentioned by the patient.
          // IMPORTANT: Only filter NEW symptoms added this turn — symptoms already established
          // in prior turns (present in currentMemory.symptoms) are trusted and preserved.
          // This prevents the truncated conversationHistory window (last 11 messages) from
          // incorrectly discarding symptoms the patient mentioned early in the conversation.
          const previousSymptomNames = new Set(
            (currentMemory.symptoms || []).map(s => s.name.toLowerCase())
          );
          const SYMPTOM_SYNONYM_GROUPS = [
            ['fatigue', 'tired', 'exhausted', 'lethargy', 'lethargic', 'weakness', 'weak'],
            ['fever', 'temperature', 'feverish', 'chills', 'shiver'],
            ['headache', 'head pain', 'migraine'],
            ['nausea', 'nauseated', 'nauseous', 'vomit'],
            ['dizziness', 'dizzy', 'vertigo', 'lightheaded'],
            ['cough', 'coughing'],
            ['sore throat', 'throat'],
            ['congestion', 'congested', 'stuffy', 'runny nose', 'nasal'],
            ['shortness of breath', 'breathless', 'breathing difficulty'],
            ['anxiety', 'anxious', 'worried', 'nervous'],
            ['insomnia', 'sleep problem', 'trouble sleeping'],
          ];
          // symptom facts extracted by the pipeline (persists across ALL turns, not just last 11)
          const symptomFactTexts = (finalMemory.facts || [])
            .filter(f => f.category === 'symptom')
            .map(f => f.text.toLowerCase());

          finalMemory.symptoms = (finalMemory.symptoms || []).filter(sym => {
            const symName = sym.name.toLowerCase();
            const symWords = symName.split(/\s+/).filter(w => w.length > 2);
            // 1. Keep symptoms established in previous turns (already patient-validated)
            if (previousSymptomNames.has(symName)) return true;
            // 2. Keep symptoms backed by a fact entry (extracted from patient text by the pipeline)
            //    This recovers sessions where symptoms were wrongly cleared but facts still exist
            if (symptomFactTexts.some(ft => symWords.some(w => ft.includes(w)))) return true;
            // 3. Direct word match in recent patient text (last 11 messages)
            if (symWords.some(w => allPatientText.includes(w))) return true;
            // 4. Synonym group match (handles "tired" → "fatigue" etc.)
            for (const group of SYMPTOM_SYNONYM_GROUPS) {
              if (group.some(term => symName.includes(term) || term.includes(symName))) {
                if (group.some(term => allPatientText.includes(term))) return true;
              }
            }
            return false;
          });

          // Validate chief_complaint: if it doesn't match patient words, derive from first symptom
          if (finalMemory.chiefComplaint) {
            const ccWords = finalMemory.chiefComplaint.toLowerCase().split(/\s+/).filter(w => w.length > 3);
            const patientMentionedCC = ccWords.some(w => allPatientText.includes(w));
            if (!patientMentionedCC) {
              // Reset — let the next turn's fact extractor derive it from actual patient words
              const firstPatientSymptom = finalMemory.symptoms?.find(s => {
                const sWords = s.name.toLowerCase().split(/\s+/);
                return sWords.some(w => allPatientText.includes(w));
              });
              finalMemory.chiefComplaint = firstPatientSymptom?.name || null;
            }
          }

          // Step 9: Hallucination verification (post-reply, non-blocking for UX)
          // Result is used for memory confidence tracking only — reply already sent
          if (retrievedContext.length > 0) {
            try {
              const verification = await verifyResponse(doctorOutput.reply, retrievedContext, finalMemory);
              if (verification) applyVerificationResult(doctorOutput.reply, verification);
            } catch (err) {
              console.error('[ChatAPI] Verification error (non-fatal):', err.message);
            }
          }

          // fullResponse alias kept for report generation below
          const fullResponse = doctorOutput.reply;

          // Step 10: Memory event + report readiness check
          const reportReady = isReportReady(finalMemory);

          // Step 11: Auto-generate report when ready (55s timeout, isolated try-catch)
          const willSendHandoff = reportReady && !clientMemory?.reportGenerated && !clientMemory?.handoffSent;
          if (willSendHandoff) finalMemory.handoffSent = true;

          send({ type: 'memory', data: { ...finalMemory, reportReady } });

          if (reportReady && !clientMemory?.reportGenerated) {
            send({ type: 'stage', label: 'Preparing your health summary...' });

            // Show handoff message only once per session (dedup via handoffSent flag)
            if (willSendHandoff) {
              const handoff = generateHandoffMessage(finalMemory);
              send({ type: 'handoff', content: handoff });
            }

            const historyWithResponse = [
              ...fullHistory,
              { role: 'assistant', content: fullResponse },
            ];

            // Fetch report-specific RAG context using chief complaint + symptoms as query
            let reportContext = retrievedContext; // reuse existing if available
            try {
              const reportQuery = [
                finalMemory.chiefComplaint,
                ...(finalMemory.symptoms || []).slice(0, 3).map(s => s.name),
              ].filter(Boolean).join(' ');
              if (reportQuery) {
                const reportRetrieval = await hybridRetrieve(reportQuery, { topK: 6 });
                if (reportRetrieval.results?.length > 0) {
                  reportContext = reportRetrieval.results;
                }
              }
            } catch { /* non-fatal, fall back to existing context */ }

            try {
              const report = await Promise.race([
                generateReport(finalMemory, historyWithResponse, reportContext),
                new Promise((_, reject) =>
                  setTimeout(() => reject(new Error('Report timed out after 85s')), 85000)
                ),
              ]);
              // Send if there is any content — even partial success is better than silence
              if (report?.report && report.report.length > 50) {
                send({ type: 'report', data: { ...report, success: true } });
              } else {
                console.error('[ChatAPI] Report returned no content:', JSON.stringify(report));
                // Tell the client to show the manual Generate Report button
                send({ type: 'report_failed' });
              }
            } catch (reportErr) {
              console.error('[ChatAPI] Report generation failed (non-fatal):', reportErr.message);
              // Tell the client report generation failed so it can prompt manual retry
              send({ type: 'report_failed' });
            }
          }

        } catch (error) {
          console.error('[ChatAPI] Pipeline error:', error);
          send({ type: 'error', message: 'Something went wrong. Please try again.' });
        } finally {
          sendDone();
          controller.close();
        }
      }
    });

    return new Response(stream, { headers: sseHeaders() });

  } catch (error) {
    console.error('[ChatAPI] Request error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

function sseHeaders() {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  };
}

function createSSEStream(events) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`));
      controller.close();
    }
  });
}
