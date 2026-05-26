/**
 * Report Generation Agent — MedChat v3
 * Generates comprehensive medical pre-report with SOAP note,
 * differential diagnosis, and recommended investigations.
 * Also generates a warm handoff message for the patient.
 */
import { chatCompletion } from '../azure/client.js';

const REPORT_PROMPT = `You are a medical report generation system. Given a patient's conversation history and extracted clinical data, generate a comprehensive medical pre-report.

Generate the report in this EXACT markdown format:

# Patient Pre-Report
**Generated:** [current date/time]
**Status:** Requires Doctor Review

---

## Patient Information
- **Name:** [name or "Not provided"]
- **Age/Gender:** [if available]

## Chief Complaint
[In patient's own words - quote directly from conversation]

## History of Present Illness
**Duration:** [timeline]
**Severity:** [scale/description]
**Pattern:** [episodic/continuous/progressive]
**Associated Symptoms:** [list]
**Aggravating Factors:** [if known]
**Relieving Factors:** [if known]

## Relevant Medical History
- **Previous Conditions:** [list or "None reported"]
- **Current Medications:** [list or "None reported"]
- **Allergies:** [list or "None reported"]
- **Family History:** [list or "None reported"]
- **Social/Lifestyle:** [relevant details]

## SOAP Note

### Subjective
[Patient's reported symptoms and concerns in clinical narrative form]

### Objective
[Any vital signs, lab results, or observable data mentioned]

### Assessment
[Differential diagnoses with confidence-weighted analysis]

**Differential Diagnoses:**
1. **[Condition 1]** (Likelihood: High/Moderate/Low)
   - Supporting: [evidence from conversation]
   - Against: [if any]

2. **[Condition 2]** (Likelihood: High/Moderate/Low)
   - Supporting: [evidence]

3. **[Condition 3]** (Likelihood: High/Moderate/Low)
   - Supporting: [evidence]

### Plan
**Recommended Investigations:**
- [Test 1] — [rationale]
- [Test 2] — [rationale]

**Recommended Next Steps:**
1. [Step 1]
2. [Step 2]
3. [Step 3]

**Follow-up Timeline:** [suggested]

## Red Flags / Urgency
**Level:** [None / Routine / Urgent / Emergency]
**Notes:** [any red flags identified]

---
**AI Confidence:** [percentage]
**Requires:** Doctor validation before patient communication

RULES:
- Be thorough but concise
- Use proper medical terminology with plain language explanations
- Never make definitive diagnoses — always frame as "differential" or "possible"
- Include rationale for each recommended investigation
- Flag any red flags prominently
- Base everything on information ACTUALLY provided in the conversation`;

/**
 * Generate a comprehensive medical pre-report
 * @param {object} memory             - Extracted session memory
 * @param {Array}  conversationHistory - Full conversation transcript
 * @param {Array}  retrievedContext   - RAG chunks relevant to chief complaint (optional)
 */
export async function generateReport(memory, conversationHistory, retrievedContext = []) {
  const historyStr = conversationHistory.map(m =>
    `${m.role === 'user' ? 'Patient' : 'MedChat'}: ${m.content}`
  ).join('\n\n');

  const memoryStr = JSON.stringify({
    name: memory.name,
    ageGender: memory.ageGender,
    chiefComplaint: memory.chiefComplaint,
    symptoms: memory.symptoms,
    medicalHistory: memory.medicalHistory,
    medications: memory.medications,
    allergies: memory.allergies,
    familyHistory: memory.familyHistory,
    socialHistory: memory.socialHistory,
    vitalSigns: memory.vitalSigns,
    labResults: memory.labResults,
    lifestyle: memory.lifestyle,
  }, null, 2);

  // Top RAG chunks as a clinical reference block (max 5, 300 chars each)
  const ragSection = retrievedContext.length > 0
    ? '\n\n## Relevant Clinical References (use to inform differentials and investigations — do not cite directly)\n' +
      retrievedContext.slice(0, 5).map((r, i) =>
        `[${i + 1}] ${(r.content || r.text || '').substring(0, 300)}`
      ).join('\n')
    : '';

  const messages = [
    { role: 'system', content: REPORT_PROMPT },
    { role: 'user', content: `## Extracted Clinical Data
${memoryStr}${ragSection}

## Full Conversation Transcript
${historyStr}

Generate the complete medical pre-report now. Today's date: ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.` }
  ];

  try {
    console.log('[ReportAgent] Starting report generation for:', memory.chiefComplaint);
    const response = await chatCompletion(messages, {
      temperature: 0.2,
      maxTokens: 1800,  // Reduced from 3000 — prevents hang on slow models
    });

    const reportContent = response.choices[0]?.message?.content || '';
    console.log('[ReportAgent] Report generated, length:', reportContent.length);

    return {
      success: true,
      report: reportContent,
      generatedAt: new Date().toISOString(),
      confidence: memory.informationCompleteness,
      patientName: memory.name || 'Not provided',
      chiefComplaint: memory.chiefComplaint,
    };
  } catch (error) {
    console.error('[ReportAgent] Error:', error.message);
    return {
      success: false,
      report: 'Unable to generate report. Please try again.',
      error: error.message,
    };
  }
}

/**
 * Generate a warm, informative handoff message shown to the patient when
 * the report is auto-triggered. Mirrors pd_chat's generate_handoff_message.
 */
export function generateHandoffMessage(memory) {
  const complaint = memory.chiefComplaint || 'your symptoms';
  const symptomList = (memory.symptoms || []).slice(0, 3).map(s => s.name).join(', ');

  const specialist = _suggestSpecialist(memory);

  return [
    `Thank you for sharing all of that with me. Based on what you have described — particularly ${complaint}${symptomList ? ` and associated ${symptomList}` : ''} — I have gathered enough information to prepare a clinical pre-report for a doctor to review.`,
    `I will generate your summary now. Please note that this is informational only and requires a qualified doctor to evaluate and confirm. ${specialist ? `Given your presentation, a ${specialist} would be a good starting point.` : ''}`,
    `Is there anything else you would like to add before I finalize the report?`,
  ].join('\n\n');
}

function _suggestSpecialist(memory) {
  const text = [
    memory.chiefComplaint || '',
    ...(memory.symptoms || []).map(s => s.name),
    ...(memory.medicalHistory || []),
  ].join(' ').toLowerCase();

  if (/menstrual|period|ovarian|pcos|pmos|irregular.*period|ovulat/.test(text)) return 'Gynecologist or Endocrinologist';
  if (/thyroid|hormon|diabetes|metabolic/.test(text)) return 'Endocrinologist';
  if (/heart|chest|cardiac|palpitat|blood pressure/.test(text)) return 'Cardiologist';
  if (/skin|rash|eczema|acne|psoriasis/.test(text)) return 'Dermatologist';
  if (/joint|back|muscle|fracture|gout|arthritis/.test(text)) return 'Orthopedist';
  if (/lung|breath|cough|asthma|copd/.test(text)) return 'Pulmonologist';
  if (/mental|anxiety|depress|panic|ptsd/.test(text)) return 'Psychiatrist or Psychologist';
  if (/stomach|abdomen|bowel|digest|liver/.test(text)) return 'Gastroenterologist';
  return 'General Physician';
}
