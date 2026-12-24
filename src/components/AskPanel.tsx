import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { MessageSquare, Send, Trash2, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';

interface AskLink {
  label: string;
  href: string;
  entity_type: 'order' | 'machine';
}

interface AskMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  links: AskLink[];
  created_at: string;
}

interface AskConversationResponse {
  configured: boolean;
  conversation_id: string | null;
  messages: AskMessage[];
}

export function AskPanel() {
  const { showToast } = useAuth();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [configured, setConfigured] = useState(true);
  const [messages, setMessages] = useState<AskMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  const loadConversation = async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await apiFetch<AskConversationResponse>('/api/ask/conversation');
      setConfigured(Boolean(res.configured));
      setMessages(res.messages || []);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load conversation.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadConversation();
    }
  }, [open]);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setErrorMsg('');
    try {
      const res = await apiFetch<{
        conversation_id: string;
        user_message: AskMessage;
        assistant_message: AskMessage;
      }>('/api/ask/message', {
        method: 'POST',
        body: JSON.stringify({ question: trimmed }),
      });
      setMessages((prev) => [...prev, res.user_message, res.assistant_message]);
      setQuestion('');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to answer right now.';
      setErrorMsg(msg);
      if (/GEMINI_API_KEY/i.test(msg)) setConfigured(false);
    } finally {
      setSending(false);
    }
  };

  const handleClear = async () => {
    try {
      await apiFetch<void>('/api/ask/conversation', { method: 'DELETE' });
      setMessages([]);
      setErrorMsg('');
      showToast('Conversation cleared.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to clear conversation.', 'error');
    }
  };

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Ask"
          className="fixed bottom-4 right-4 z-40 h-10 px-3.5 rounded-md bg-[var(--ink)] text-[var(--sf)] border border-[var(--ink)] shadow-sm inline-flex items-center gap-2 text-xs font-semibold hover:opacity-90 cursor-pointer print:hidden"
        >
          <MessageSquare className="w-4 h-4 shrink-0" />
          <span>Ask</span>
        </button>
      )}

      {open && (
        <aside
          aria-label="Ask assistant"
          className="fixed top-0 right-0 bottom-0 z-50 w-[400px] max-w-full bg-[var(--sf)] border-l border-[var(--ln)] shadow-lg flex flex-col print:hidden"
        >
          <div className="h-14 px-4 border-b border-[var(--ln)] flex items-center justify-between gap-2 shrink-0">
            <div>
              <div className="text-sm font-bold text-[var(--ink)]">Ask</div>
              <div className="text-[11px] text-[var(--mu)]">Read-only plan data assistant</div>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleClear}
                disabled={messages.length === 0 || sending}
                className="h-8 px-2.5 inline-flex items-center gap-1 text-xs border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] disabled:opacity-40 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Clear conversation</span>
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close Ask panel"
                className="w-8 h-8 inline-flex items-center justify-center rounded hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {!configured && (
            <div className="mx-3 mt-3 px-3 py-2 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] text-xs">
              Ask assistant is not configured. Set GEMINI_API_KEY in Secrets to enable it.
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3 text-xs">
            {loading ? (
              <div className="text-[var(--mu)] py-4 text-center">Loading conversation...</div>
            ) : messages.length === 0 ? (
              <div className="text-[var(--mu)] py-6 text-center px-4">
                Ask a read-only question about your permitted plan data. Conversations are kept for 30 days.
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex flex-col gap-1 ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`max-w-[90%] px-3 py-2 rounded-md whitespace-pre-wrap break-words ${
                      m.role === 'user'
                        ? 'bg-[var(--ac)] text-[var(--ac-ink)]'
                        : 'bg-[var(--sf-2)] border border-[var(--ln)] text-[var(--ink)]'
                    }`}
                  >
                    {m.content}
                  </div>
                  {m.role === 'assistant' && m.links && m.links.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mt-0.5">
                      {m.links.map((lnk) => (
                        <Link
                          key={`${m.id}-${lnk.label}`}
                          to={lnk.href}
                          onClick={() => setOpen(false)}
                          className="px-2 py-0.5 rounded border border-[var(--ln)] bg-[var(--sf)] text-[var(--ink)] hover:bg-[var(--muted-bg)] text-[11px] font-medium"
                        >
                          {lnk.label}
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
            <div ref={endRef} />
          </div>

          {errorMsg && (
            <div className="mx-3 mb-2 px-3 py-2 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] text-xs">
              {errorMsg}
            </div>
          )}

          <form onSubmit={handleSend} className="p-3 border-t border-[var(--ln)] flex items-end gap-2 shrink-0">
            <textarea
              rows={2}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about orders, machines, alerts, or stock..."
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend(e);
                }
              }}
              className="flex-1 px-2.5 py-2 text-xs border border-[var(--ln)] rounded bg-[var(--sf)] resize-none"
            />
            <button
              type="submit"
              disabled={!question.trim() || sending}
              aria-label="Send question"
              className="h-9 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40 cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{sending ? 'Sending...' : 'Send'}</span>
            </button>
          </form>
        </aside>
      )}
    </>
  );
}
