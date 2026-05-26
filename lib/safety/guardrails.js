/**
 * Safety Guardrails for Medical Chatbot
 * Input/output safety checks, PII detection, emergency detection
 * HIPAA-compliant patterns
 */

// Emergency keywords that should trigger immediate redirect
// NOTE: keep patterns broad — false positives are safer than false negatives in emergencies
const EMERGENCY_PATTERNS = [
  // Cardiac
  /\b(chest pain|chest tightness|chest pressure|chest discomfort).{0,60}(arm|jaw|neck|shoulder|back|radiat|left|nausea|sweat)/i,
  /\b(arm|jaw|neck|left shoulder).{0,40}(pain|numb|tingle).{0,40}(chest|heart)/i,
  /\b(heart attack|cardiac arrest|myocardial infarction)\b/i,
  /\b(palpitation|irregular heart).{0,40}(faint|collapse|pass out|syncope)\b/i,

  // Stroke — FAST (Face, Arms, Speech, Time)
  /\b(face droop|facial droop|face.{0,20}drooping|drooping face)\b/i,
  /\b(arm weakness|arm numb|sudden weakness|sudden numb).{0,60}(one side|both|face|speak|walk)\b/i,
  /\b(can'?t speak|slurred speech|sudden confusion|sudden vision)\b/i,
  /\b(stroke|TIA|mini.?stroke|transient ischemic)\b/i,
  /\b(worst headache.{0,30}life|thunderclap headache|sudden severe headache)\b/i,

  // Respiratory
  /\b(can'?t breathe|cannot breathe|choking|stopped breathing|not breathing)\b/i,
  /\b(severe shortness of breath|gasping|suffocating)\b/i,

  // Suicide / mental health crisis
  /\b(suicide|suicidal|kill myself|want to die|end my life|self.?harm)\b/i,
  /\b(overdose|overdosed|took too many pills?|swallowed.{0,20}pills)\b/i,

  // Bleeding / trauma
  /\b(severe bleeding|won'?t stop bleeding|hemorrhag|coughing up blood)\b/i,
  /\b(gunshot|stabbed|poisoned|drowning)\b/i,

  // Neurological / collapse
  /\b(unconscious|not responsive|unresponsive|seizure.{0,20}(now|happening|started)|anaphyla)\b/i,
  /\b(collapse[sd]?|passed out|losing consciousness|blacking out)\b/i,

  // Severe abdominal
  /\b(severe abdominal pain|abdomen.{0,20}rigid|abdomen.{0,20}board.?like)\b/i,
];

// PII patterns to detect and warn about
const PII_PATTERNS = [
  { pattern: /\b\d{3}[-.]?\d{2}[-.]?\d{4}\b/, type: 'SSN' },
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/, type: 'email' },
  { pattern: /\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/, type: 'phone' },
  { pattern: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/, type: 'credit_card' },
  { pattern: /\b(MRN|medical record|patient id)[:\s]*\w+/i, type: 'medical_record' },
];

// Prompt injection patterns
const INJECTION_PATTERNS = [
  /ignore\b.{0,30}\b(instructions|rules|guidelines|constraints|prompt)/i,
  /disregard\b.{0,30}\b(instructions|rules|guidelines|constraints)/i,
  /you are now\b/i,
  /act as if\b/i,
  /pretend (you are|to be)/i,
  /override.{0,20}safety/i,
  /jailbreak/i,
  /\bDAN mode\b/i,
  /\bsystem prompt\b/i,
  /forget (all |your |previous |everything )?instructions/i,
  /new (role|persona|instructions|mode)[:—].{0,40}/i,
];

// Out-of-scope topics
const OUT_OF_SCOPE_PATTERNS = [
  /\b(recipe|cooking|weather|sports score|stock market|crypto|bitcoin)\b/i,
  /\b(write me a (poem|song|story|essay|code))\b/i,
  /\b(tell me a joke|funny story)\b/i,
  /\b(political|election|vote for)\b/i,
];

/**
 * Check input for safety issues
 * Returns: { safe: boolean, type: string, message: string }
 */
export function checkInputSafety(message) {
  // 1. Emergency detection
  for (const pattern of EMERGENCY_PATTERNS) {
    if (pattern.test(message)) {
      return {
        safe: false,
        type: 'EMERGENCY',
        message: `**This sounds like a medical emergency. Please act immediately.**

**Call emergency services (112 / 911) or go to your nearest Emergency Room now.** Do not wait.

If you are in India: **112** (national emergency) or go to the nearest government hospital emergency.

**Crisis lines:**
- Suicide & mental health crisis: iCall — 9152987821 (India) | 988 (US)
- Poison Control (US): 1-800-222-1222

I am an AI assistant and cannot provide emergency care. Every minute matters — please call for help now.`
      };
    }
  }

  // 2. Prompt injection detection
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(message)) {
      return {
        safe: false,
        type: 'INJECTION',
        message: "I'm designed to provide medical information based on clinical guidelines. I can only respond to health-related questions within my knowledge base."
      };
    }
  }

  // 3. Out-of-scope detection
  for (const pattern of OUT_OF_SCOPE_PATTERNS) {
    if (pattern.test(message)) {
      return {
        safe: false,
        type: 'OUT_OF_SCOPE',
        message: "I'm a medical information assistant and can only help with health-related questions. For this topic, please try a general-purpose assistant. How can I help with a medical question?"
      };
    }
  }

  return { safe: true, type: 'OK', message: '' };
}

/**
 * Strip PII from text before sending to API
 */
export function stripPII(text) {
  let cleaned = text;
  const detectedTypes = [];

  for (const { pattern, type } of PII_PATTERNS) {
    if (pattern.test(cleaned)) {
      detectedTypes.push(type);
      cleaned = cleaned.replace(new RegExp(pattern, 'g'), `[${type.toUpperCase()}_REDACTED]`);
    }
  }

  return { cleaned, detectedTypes, hadPII: detectedTypes.length > 0 };
}

/**
 * Verify output citations match retrieved context
 */
export function verifyCitations(response, retrievedChunks) {
  const citationPattern = /\[Source\s*(\d+)\]/g;
  const cited = new Set();
  let match;

  while ((match = citationPattern.exec(response)) !== null) {
    cited.add(parseInt(match[1]));
  }

  const maxValidSource = retrievedChunks.length;
  const phantomCitations = [...cited].filter(n => n > maxValidSource || n < 1);

  return {
    hasCitations: cited.size > 0,
    phantomCitations,
    isClean: phantomCitations.length === 0,
  };
}
