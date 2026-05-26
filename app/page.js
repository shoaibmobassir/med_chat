'use client';

import { useState, useRef, useEffect, useCallback } from 'react';

// ─── Parse flat markdown report into named sections ───────────────────────────
function parseReportSections(markdown) {
  if (!markdown) return [];
  const lines = markdown.split('\n');
  const sections = [];
  let current = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)/);
    const h1 = line.match(/^#\s+(.+)/);
    if (h2 || (h1 && !current)) {
      const rawTitle = (h2 || h1)[1].trim();
      // Skip the top-level title "Patient Pre-Report"
      if (/patient pre.?report/i.test(rawTitle)) continue;
      const DISPLAY = {
        'history of present illness': 'History Summary',
        'soap note': 'SOAP Note',
        'red flags': 'Red Flags & Urgency',
        'red flags / urgency': 'Red Flags & Urgency',
        'relevant medical history': 'Medical History',
        'patient information': 'Patient Information',
        'chief complaint': 'Chief Complaint',
        'plan': 'Recommended Next Steps',
      };
      const key = rawTitle.toLowerCase().replace(/[^a-z /]/g, '');
      const display = DISPLAY[key] || rawTitle;
      current = { title: display, rawTitle, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }

  return sections.map(s => ({ ...s, content: s.lines.join('\n').trim() }));
}

// ─── Extract urgency level from report text ────────────────────────────────
function extractUrgency(markdown) {
  if (!markdown) return 'routine';
  const m = markdown.match(/\*\*Level:\*\*\s*(None|Routine|Urgent|Emergency)/i);
  if (!m) return 'routine';
  return m[1].toLowerCase();
}

// ─── Report Card Component ─────────────────────────────────────────────────
function ReportCard({ report }) {
  const sections = parseReportSections(report.report);
  const urgency = extractUrgency(report.report);
  const [expanded, setExpanded] = useState(new Set(['Chief Complaint', 'History Summary']));

  const toggle = (title) => {
    setExpanded(prev => {
      const next = new Set(prev);
      next.has(title) ? next.delete(title) : next.add(title);
      return next;
    });
  };

  const expandAll = () => setExpanded(new Set(sections.map(s => s.title)));

  const printReport = () => {
    // Expand all sections first, then print
    expandAll();
    setTimeout(() => window.print(), 150);
  };

  const renderMarkdownLocal = (text) => {
    if (!text) return '';
    return text
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/g, '<em>$1</em>')
      .replace(/`(.*?)`/g, '<code>$1</code>')
      .replace(/^### (.*$)/gm, '<h3>$1</h3>')
      .replace(/^## (.*$)/gm, '<h2>$1</h2>')
      .replace(/^- (.*$)/gm, '<li>$1</li>')
      .replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>')
      .replace(/^\d+\. (.*$)/gm, '<li>$1</li>')
      .replace(/^---$/gm, '<hr />')
      .replace(/\n{2,}/g, '</p><p>')
      .replace(/\n/g, '<br/>');
  };

  const urgencyColors = {
    none: 'urgency-none',
    routine: 'urgency-routine',
    urgent: 'urgency-urgent',
    emergency: 'urgency-emergency',
  };
  const urgencyClass = urgencyColors[urgency] || 'urgency-routine';

  return (
    <div className="report-card-v2" id="report-print-area">
      {/* Top bar */}
      <div className="report-top-bar">
        <span className="report-review-badge">For doctor review — not a final diagnosis. Requires physician validation.</span>
      </div>

      {/* Header row */}
      <div className="report-header-row">
        <div className="report-header-left">
          <h3 className="report-title">Patient Pre-Report</h3>
          <span className={`urgency-badge ${urgencyClass}`}>{urgency.toUpperCase()}</span>
        </div>
        <button className="report-pdf-btn" onClick={printReport} title="Download / Print PDF">
          Download PDF
        </button>
      </div>

      {/* Accordion sections */}
      <div className="report-sections">
        {sections.map(section => (
          <div key={section.title} className="report-section">
            <button
              className={`report-section-header ${expanded.has(section.title) ? 'open' : ''}`}
              onClick={() => toggle(section.title)}
            >
              <span>{section.title}</span>
              <span className="report-section-toggle">{expanded.has(section.title) ? '−' : '+'}</span>
            </button>
            {expanded.has(section.title) && (
              <div
                className="report-section-body"
                dangerouslySetInnerHTML={{ __html: renderMarkdownLocal(section.content) }}
              />
            )}
          </div>
        ))}
      </div>

      {/* Footer */}
      <div className="report-footer-bar">
        <span>AI Confidence: {Math.round((report.confidence || 0.7) * 100)}%</span>
        <span>·</span>
        <span>Generated: {new Date(report.generatedAt).toLocaleString()}</span>
      </div>
    </div>
  );
}

const WELCOME_CHIPS = [
  "I've been feeling very tired lately",
  "I have a sore throat and congestion",
  "My back has been hurting for a few weeks",
  "I've been getting frequent headaches",
  "I've been feeling anxious and have trouble sleeping",
  "What health screenings should I get at 40?",
];

export default function Home() {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [currentStage, setCurrentStage] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [conversations, setConversations] = useState([{ id: 1, title: 'New Conversation', active: true }]);
  const [memory, setMemory] = useState(null);
  const [report, setReport] = useState(null);
  const [reportGenerating, setReportGenerating] = useState(false);
  const [reportFailed, setReportFailed] = useState(false);
  const messagesEndRef = useRef(null);
  const textareaRef = useRef(null);
  const saveTimerRef = useRef(null);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(() => { scrollToBottom(); }, [messages, report, reportFailed, scrollToBottom]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 150) + 'px';
    }
  }, [input]);

  // Load persisted session from localStorage on mount
  useEffect(() => {
    try {
      const saved = localStorage.getItem('medchat_session');
      if (saved) {
        const { messages: m, memory: mem, report: rep, conversations: convs, timestamp } = JSON.parse(saved);
        // Restore only if session is less than 24 hours old
        if (Date.now() - timestamp < 24 * 60 * 60 * 1000) {
          if (m?.length > 0) {
            setMessages(m);
            // Only restore memory/report alongside their conversation — never orphaned
            if (mem) setMemory(mem);
            if (rep) setReport(rep);
          }
          if (convs?.length > 0) setConversations(convs);
        }
      }
    } catch { /* ignore corrupt storage */ }
  }, []);

  // Debounced save to localStorage whenever key state changes
  useEffect(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      try {
        if (messages.length > 0 || memory) {
          localStorage.setItem('medchat_session', JSON.stringify({
            messages: messages.slice(-60),
            memory,
            report,
            conversations: conversations.slice(0, 10),
            timestamp: Date.now(),
          }));
        }
      } catch { /* ignore quota errors */ }
    }, 800);
    return () => clearTimeout(saveTimerRef.current);
  }, [messages, memory, report, conversations]);

  const sendMessage = useCallback(async (text) => {
    const userMessage = text || input.trim();
    if (!userMessage || isLoading) return;

    setInput('');
    setIsLoading(true);

    const newMessages = [...messages, { role: 'user', content: userMessage }];
    setMessages(newMessages);

    if (messages.length === 0) {
      setConversations(prev => prev.map(c =>
        c.active ? { ...c, title: userMessage.substring(0, 40) + (userMessage.length > 40 ? '...' : '') } : c
      ));
    }

    const assistantIndex = newMessages.length;
    setMessages(prev => [...prev, { role: 'assistant', content: '', loading: true }]);

    try {
      // FIX: send the history BEFORE the new message — the server appends the
      // current message itself after PII-stripping, so we must NOT include it here.
      // Sending newMessages (which already has the new msg) caused every message
      // to appear twice in the LLM context.
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: userMessage,
          conversationHistory: messages.slice(-11),
          // If this is the first message of a fresh conversation, never send stale
          // memory from a previous session still in state/localStorage
          // If reportGenerated is set but the report was never actually shown (e.g., SSE
          // connection dropped before the report event arrived), reset the flag so the
          // server will regenerate it rather than silently skipping it.
          memory: messages.length === 0
            ? null
            : (memory?.reportGenerated && !report)
              ? { ...memory, reportGenerated: false }
              : memory,
        }),
      });

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let assistantContent = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const data = JSON.parse(line.slice(6));

            switch (data.type) {
              case 'stage':
                setCurrentStage(data.label || '');
                break;
              case 'content':
                // Incremental text chunks (legacy streaming path)
                assistantContent += data.content;
                setMessages(prev => {
                  const updated = [...prev];
                  updated[assistantIndex] = { role: 'assistant', content: assistantContent, loading: false };
                  return updated;
                });
                break;
              case 'complete':
                // Full reply at once (new JSON doctor turn path)
                assistantContent = data.content;
                setMessages(prev => {
                  const updated = [...prev];
                  updated[assistantIndex] = { role: 'assistant', content: assistantContent, loading: false };
                  return updated;
                });
                break;
              case 'handoff':
                // Handoff message shown as a separate assistant message before the report
                if (data.content) {
                  setMessages(prev => [
                    ...prev,
                    { role: 'assistant', content: data.content, loading: false, isHandoff: true },
                  ]);
                }
                break;
              case 'memory':
                setMemory(data.data);
                break;
              case 'report':
                if (data.data?.success) {
                  setReport(data.data);
                  setReportFailed(false);
                  setMemory(prev => prev ? { ...prev, reportGenerated: true } : prev);
                }
                break;
              case 'report_failed':
                setReportFailed(true);
                break;
              case 'error':
                setMessages(prev => {
                  const updated = [...prev];
                  updated[assistantIndex] = { role: 'assistant', content: data.message || 'Something went wrong. Please try again.', loading: false };
                  return updated;
                });
                break;
              case 'verification':
              case 'done':
                break;
            }
          } catch {}
        }
      }
    } catch (error) {
      setMessages(prev => {
        const updated = [...prev];
        updated[assistantIndex] = { role: 'assistant', content: 'Connection error. Please try again.', loading: false };
        return updated;
      });
    } finally {
      setIsLoading(false);
      setCurrentStage('');
    }
  }, [input, isLoading, messages, memory]);

  const generateReportManual = useCallback(async () => {
    if (reportGenerating || !memory?.chiefComplaint) return;
    setReportGenerating(true);

    try {
      const response = await fetch('/api/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memory, conversationHistory: messages }),
      });

      const data = await response.json();
      // Only set report if the response actually contains report content
      if (data.report && data.report.length > 50) {
        setReport(data);
        setReportFailed(false);
        setMemory(prev => prev ? { ...prev, reportGenerated: true } : prev);
      } else {
        console.error('Report returned no content:', data);
        setReportFailed(true);
      }
    } catch (error) {
      console.error('Report generation failed:', error);
      setReportFailed(true);
    } finally {
      setReportGenerating(false);
    }
  }, [memory, messages, reportGenerating]);

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const newChat = () => {
    setMessages([]);
    setMemory(null);
    setReport(null);
    setReportFailed(false);
    const id = Date.now();
    setConversations(prev => [
      { id, title: 'New Conversation', active: true },
      ...prev.map(c => ({ ...c, active: false }))
    ]);
    try { localStorage.removeItem('medchat_session'); } catch {}
  };

  const renderMarkdown = (text) => {
    if (!text) return '';
    return text
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/g, '<em>$1</em>')
      .replace(/`(.*?)`/g, '<code>$1</code>')
      .replace(/^### (.*$)/gm, '<h3>$1</h3>')
      .replace(/^## (.*$)/gm, '<h2>$1</h2>')
      .replace(/^# (.*$)/gm, '<h1>$1</h1>')
      .replace(/^- (.*$)/gm, '<li>$1</li>')
      .replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>')
      .replace(/^\d+\. (.*$)/gm, '<li>$1</li>')
      .replace(/^---$/gm, '<hr />')
      .replace(/\n{2,}/g, '</p><p>')
      .replace(/\n/g, '<br/>');
  };

  // Blended readiness: 30% LLM self-score + 70% checklist (mirrors server isReportReady formula)
  const completeness = memory
    ? Math.min(1, 0.3 * (memory.llmReadinessScore || 0) + 0.7 * (memory.informationCompleteness || 0))
    : 0;
  // Show completeness as qualitative label rather than a misleading 100%
  const completenessLabel = completeness >= 0.95
    ? 'Sufficient for report'
    : completeness >= 0.7
    ? 'Initial intake complete'
    : 'Gathering info';
  // Show button: at turn >= 5 with chief complaint + symptoms, OR if auto-report failed
  const showReportButton = memory?.chiefComplaint && memory?.turnCount >= 5 && (!report || reportFailed);

  return (
    <div className="app-layout">
      <div className={`sidebar-overlay ${sidebarOpen ? 'open' : ''}`} onClick={() => setSidebarOpen(false)} />

      {/* Sidebar */}
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="sidebar-header">
          <div className="sidebar-logo">
            <div className="sidebar-logo-icon">M</div>
            <div>
              <h1>MedChat</h1>
              <span>Clinical AI Companion</span>
            </div>
          </div>
          <button className="new-chat-btn" onClick={newChat} id="new-chat-btn">
            New Conversation
          </button>
        </div>

        {/* Memory Panel */}
        {memory && (memory.symptoms?.length > 0 || memory.facts?.length > 0) && (
          <div className="memory-panel">
            <div className="memory-panel-title">Gathered Information</div>

            {memory.chiefComplaint && (
              <div className="memory-item">
                <span className="memory-label">Concern</span>
                <span className="memory-value">{memory.chiefComplaint}</span>
              </div>
            )}

            {memory.symptoms?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">Symptoms</span>
                <span className="memory-value">{memory.symptoms.map(s => s.name).join(', ')}</span>
              </div>
            )}

            {memory.medications?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">Medications</span>
                <span className="memory-value">{memory.medications.join(', ')}</span>
              </div>
            )}

            {memory.medicalHistory?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">History</span>
                <span className="memory-value">{memory.medicalHistory.join(', ')}</span>
              </div>
            )}

            {memory.familyHistory?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">Family Hx</span>
                <span className="memory-value">{memory.familyHistory.join(', ')}</span>
              </div>
            )}

            {/* Confirmed negatives */}
            {memory.negatives?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">Confirmed</span>
                <span className="memory-value memory-negatives">
                  {memory.negatives.slice(0, 5).map((neg, i) => (
                    <span key={i} className="negative-badge">✓ {neg}</span>
                  ))}
                </span>
              </div>
            )}

            {/* Topics discussed */}
            {memory.topicsDiscussed?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">Discussed</span>
                <span className="memory-value memory-topics">
                  {memory.topicsDiscussed.filter(t => !t.startsWith('topic_')).slice(0, 8).map((topic, i) => (
                    <span key={i} className="topic-badge">{topic.replace(/_/g, ' ')}</span>
                  ))}
                </span>
              </div>
            )}

            {/* Facts count */}
            {memory.facts?.length > 0 && (
              <div className="memory-item">
                <span className="memory-label">Facts</span>
                <span className="memory-value">{memory.facts.length} clinical facts tracked</span>
              </div>
            )}

            <div className="completeness-bar">
              <div className="completeness-label">
                <span>{completenessLabel}</span>
                <span>{Math.round(completeness * 100)}%</span>
              </div>
              <div className="completeness-track">
                <div className="completeness-fill" style={{ width: `${completeness * 100}%` }} />
              </div>
            </div>
          </div>
        )}

        <div className="sidebar-conversations">
          {conversations.map(conv => (
            <div key={conv.id}
              className={`conversation-item ${conv.active ? 'active' : 'inactive-conversation'}`}
              title={conv.active ? '' : 'Previous conversation — click New Conversation to start fresh'}>
              {conv.title}
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <div className="safety-badge">
            <span>Health information only. Not a substitute for professional medical advice.</span>
          </div>
        </div>
      </aside>

      {/* Main */}
      <main className="main-content">
        <header className="chat-header">
          <div className="chat-header-title">
            <button className="mobile-header-btn" onClick={() => setSidebarOpen(true)}>&#9776;</button>
            <h2>MedChat</h2>
            <span className="chat-header-subtitle">Clinical AI Companion</span>
          </div>
          {showReportButton && (
            <button className="generate-report-btn" onClick={generateReportManual} disabled={reportGenerating}>
              {reportGenerating ? 'Generating...' : reportFailed ? 'Retry Report' : 'Generate Report'}
            </button>
          )}
        </header>

        <div className="messages-container" id="messages-container">
          {messages.length === 0 ? (
            <div className="welcome-screen">
              <div className="welcome-icon">M</div>
              <h2>Welcome to MedChat</h2>
              <p>I am a clinical AI companion. Describe what is bothering you and I will ask structured questions to help gather your history — the same way a doctor would before a consultation.</p>
              <p className="welcome-sub">This is health information only. Always consult a qualified doctor for diagnosis and treatment decisions.</p>
              <div className="welcome-chips">
                {WELCOME_CHIPS.map((chip, i) => (
                  <button key={i} className="welcome-chip" onClick={() => sendMessage(chip)}>{chip}</button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {messages.map((msg, i) => (
                <div key={i} className={`message ${msg.role}`}>
                  <div className="message-avatar">
                    {msg.role === 'user' ? 'P' : 'Dr'}
                  </div>
                  <div className="message-bubble">
                    {msg.loading ? (
                      <div className="typing-indicator">
                        <div className="typing-dot" /><div className="typing-dot" /><div className="typing-dot" />
                      </div>
                    ) : (
                      <div dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.content) }} />
                    )}
                  </div>
                </div>
              ))}

              {isLoading && currentStage && (
                <div className="pipeline-stages">
                  {currentStage}
                </div>
              )}

              {/* Report generation failed — inline prompt */}
              {reportFailed && !report && (
                <div className="message assistant">
                  <div className="message-avatar">Dr</div>
                  <div className="message-bubble">
                    Your clinical summary is ready to generate. Click the <strong>Retry Report</strong> button above to view it.
                  </div>
                </div>
              )}

              {/* Report Card */}
              {report && report.report && (
                <ReportCard report={report} />
              )}
            </>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Input */}
        <div className="input-area">
          <div className="input-container">
            <textarea
              ref={textareaRef}
              className="chat-textarea"
              placeholder="Tell me what's on your mind..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
              disabled={isLoading}
              id="chat-input"
            />
            <button className="send-btn" onClick={() => sendMessage()} disabled={isLoading || !input.trim()} id="send-btn">
              {isLoading ? '⏳' : '➤'}
            </button>
          </div>
          <p className="input-disclaimer">
            MedChat provides health information only. Always consult a healthcare professional for diagnosis and treatment.
          </p>
        </div>
      </main>
    </div>
  );
}
