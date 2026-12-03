import { useEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from "react";
import { channel } from "../../bridge/channel";
import type { DisplayScope } from "../../bridge/scope";
import { measureArgsBytes, SCREEN_SERVICE_ARGS_BYTES, type CallArgs } from "../../bridge/services";
import type { MeetingRecord } from "./types";

// Keep the selected meeting's evidence and transcript within both the character
// and the serialized bridge budgets, even when the text needs JSON escaping.
function meetingSource(record: MeetingRecord, transcript: string, draft: string): string {
  const evidence = {
    meeting_id: record.id,
    revision: record.revision,
    synthetic: record.profile.synthetic,
    decisions: record.profile.decisions.slice(0, 8).map((item) => ({
      timestamp: item.timestamp?.slice(0, 32) ?? null,
      quote: item.quote?.slice(0, 300) ?? null,
    })),
  };
  let low = 0;
  let high = Math.min(transcript.length, 12000);
  let source = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({ ...evidence, transcript: transcript.slice(0, middle) });
    const args = { op: "request", request_id: "00000000-0000-4000-8000-000000000000", draft, source: candidate };
    if (candidate.length <= 12000 && measureArgsBytes(args) <= SCREEN_SERVICE_ARGS_BYTES) {
      source = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return source;
}

export default function SummaryAssist({ scope, record, transcript, value, onChange, ...control }: {
  scope: DisplayScope;
  record: MeetingRecord;
  transcript: string;
  value: string;
  onChange: (value: string) => void;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const invalidate = useRef<() => void>(() => {});
  const [focused, setFocused] = useState(false);
  const [eligible, setEligible] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [completion, setCompletion] = useState("");
  const source = useMemo(() => meetingSource(record, transcript, value), [record, transcript, value]);

  useEffect(() => {
    let active = true;
    let requestId: string | null = null;
    const call = <T,>(args: CallArgs["screen.text-assist"]) => channel.bridge.call<T>(scope, "screen.text-assist", args, { keepAliveOnForbidden: true });
    const cancel = () => {
      active = false;
      setCompletion("");
      if (requestId) {
        const id = requestId;
        requestId = null;
        void call({ op: "cancel", request_id: id }).catch(() => {});
      }
    };
    invalidate.current = cancel;
    if (!focused || !eligible || composing.current || value.length > 2000 || !source || !channel.bridge.can("screen.text-assist")) return cancel;
    const timer = window.setTimeout(async () => {
      if (!active) return;
      try {
        const available = await call<{ enabled: boolean }>({ op: "available" });
        if (!active || available?.enabled !== true) return;
        requestId = crypto.randomUUID();
        const id = requestId;
        const result = await call<{ request_id: string; completion: string } | null>({ op: "request", request_id: id, draft: value, source });
        const node = input.current;
        if (active && result?.request_id === id && typeof result.completion === "string" && result.completion && node && document.activeElement === node && node.value === value && node.selectionStart === value.length && node.selectionEnd === value.length && !composing.current) {
          setCompletion(result.completion.slice(0, Math.max(0, 8000 - value.length)));
        }
      } catch {
        // Assistance is optional; editing remains available on an older or unavailable host.
      }
    }, 450);
    return () => { window.clearTimeout(timer); cancel(); };
  }, [scope, source, value, focused, eligible, generation]);

  const updateSelection = (node: HTMLTextAreaElement) => {
    const atEnd = node.selectionStart === node.value.length && node.selectionEnd === node.value.length;
    if (!atEnd) invalidate.current();
    setEligible(atEnd);
  };

  return (
    <div className="mm-summary-assist">
      {completion ? <div ref={mirror} aria-hidden="true" className="field mm-summary-mirror"><span>{value}</span><span className="mm-summary-ghost">{completion}</span></div> : null}
      <textarea
        {...control}
        ref={input}
        rows={4}
        className="field mm-summary-input"
        value={value}
        onFocus={(event) => { setFocused(true); updateSelection(event.currentTarget); }}
        onBlur={() => { invalidate.current(); setFocused(false); }}
        onSelect={(event) => updateSelection(event.currentTarget)}
        onScroll={(event) => { if (mirror.current) { mirror.current.scrollTop = event.currentTarget.scrollTop; mirror.current.scrollLeft = event.currentTarget.scrollLeft; } }}
        onCompositionStart={() => { composing.current = true; invalidate.current(); }}
        onCompositionEnd={(event) => { composing.current = false; updateSelection(event.currentTarget); setGeneration((n) => n + 1); }}
        onChange={(event) => { invalidate.current(); onChange(event.currentTarget.value); updateSelection(event.currentTarget); }}
        onKeyDown={(event) => {
          if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Escape") {
            if (completion) event.preventDefault();
            invalidate.current();
            return;
          }
          if (event.key !== "Tab" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || !completion) return;
          const node = event.currentTarget;
          if (node.selectionStart !== value.length || node.selectionEnd !== value.length || node.value !== value) return;
          event.preventDefault();
          invalidate.current();
          onChange(value + completion);
        }}
      />
    </div>
  );
}
