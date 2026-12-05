import { useLayoutEffect, useRef, useState, type TextareaHTMLAttributes } from "react";
import { channel } from "../../bridge/channel";
import type { DisplayScope } from "../../bridge/scope";
import type { CallArgs } from "../../bridge/services";
import type { MeetingRecord } from "./types";

function ghostVisible(ghost: Element, input: HTMLTextAreaElement): boolean {
  const rects = Array.from(ghost.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
  if (!rects.length) return false;
  const bounds = [input.getBoundingClientRect(), { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }];
  for (let ancestor = input.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    if (/(auto|scroll|hidden|clip)/.test(`${style.overflow} ${style.overflowX} ${style.overflowY}`)) bounds.push(ancestor.getBoundingClientRect());
  }
  return rects.every((rect) => bounds.every((bound) =>
    rect.left >= bound.left && rect.right <= bound.right && rect.top >= bound.top && rect.bottom <= bound.bottom));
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
  const sourceEligible = Boolean(record.profile.transcript.trim()) && transcript === record.profile.transcript;

  useLayoutEffect(() => {
    if (mirror.current && input.current) {
      mirror.current.scrollTop = input.current.scrollTop;
      mirror.current.scrollLeft = input.current.scrollLeft;
    }
  }, [completion]);

  useLayoutEffect(() => {
    let active = true;
    let requestId: string | null = null;
    const call = <T,>(args: CallArgs["screen.text-assist.v2"]) =>
      channel.bridge.call<T>(scope, "screen.text-assist.v2", args, {
        keepAliveOnForbidden: true,
        keepAliveOnTimeout: true,
        timeoutMs: 7000,
      });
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
    if (!focused || !eligible || composing.current || value.length > 2000 || !sourceEligible || !channel.bridge.can("screen.text-assist.v2")) return cancel;
    const timer = window.setTimeout(async () => {
      if (!active) return;
      try {
        const available = await call<{ enabled: boolean }>({ op: "available" });
        if (!active || available?.enabled !== true) return;
        const id = crypto.randomUUID();
        requestId = id;
        const result = await call<{ request_id: string; completion: string } | null>({ op: "request", request_id: id, draft: value, context: { kind: "minutes_record", record_id: record.id, revision: record.revision } });
        const node = input.current;
        if (active && result?.request_id === id && typeof result.completion === "string" && result.completion && node && document.activeElement === node && node.value === value && node.selectionStart === value.length && node.selectionEnd === value.length && !composing.current) {
          setCompletion(result.completion.slice(0, Math.max(0, 8000 - value.length)));
        }
      } catch {
        // Release the optional request without closing the record-edit bridge.
        if (active) cancel();
      }
    }, 450);
    return () => { window.clearTimeout(timer); cancel(); };
  }, [scope, record.id, record.revision, record.profile.transcript, transcript, sourceEligible, value, focused, eligible, generation]);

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
          const ghost = mirror.current?.querySelector(".mm-summary-ghost");
          if (!ghost || !ghostVisible(ghost, node)) return;
          event.preventDefault();
          invalidate.current();
          onChange(value + completion);
        }}
      />
    </div>
  );
}
