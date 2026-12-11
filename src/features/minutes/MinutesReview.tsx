import { ApiError, Button, ErrorNotice, Notice } from "@cadence/screen-ui";
import { useEffect, useRef, useState } from "react";
import { channel } from "../../bridge/channel";
import type { DisplayScope } from "../../bridge/scope";
import type { CallArgs } from "../../bridge/services";
import { useMinutesText } from "./i18n";
import { parseMeetingShowResponse } from "./model";
import SummaryAssist from "./SummaryAssist";
import type { MeetingRecord } from "./types";

type Field = "task" | "owner" | "due";
type Decision = { id: string; text: string; source_line: number | null };
type Followup = { id: string; task: string; owner: string | null; due: string | null; status: "open" | "done"; task_line: number | null; owner_line: number | null; due_line: number | null; reviewer_confirmed: Field[] };
type Draft = { summary: string; decisions: Decision[]; followups: Followup[]; removed_followup_ids: string[] };
type Pending = { id: string; revision: number; draft: Draft };
type ReviewAgent = { id: string; name: string; catalogue: string | null };
type Info = { can_approve: boolean; pending: Pending | null; draft_status: boolean; agent_required: boolean; agent: ReviewAgent | null };
type Generation = { request_id: string; expected_revision: number; record_id: string; locale: "en" | "zh-HK" };
type DraftRecovery = { check: () => Promise<void>; stop: () => void };
const FIRST_STATUS_DELAY_MS = 2_000;
const MAX_STATUS_DELAY_MS = 30_000;
const ambiguous = (e: unknown) =>
  !(e instanceof ApiError) || !e.code ||
  ["uncertain", "idempotency_in_progress", "timeout", "unavailable", "capability_unavailable"].includes(e.code);
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const line = (v: unknown): v is number | null => v === null || (Number.isSafeInteger(v) && (v as number) > 0);
const revision = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const nullableText = (v: unknown): v is string | null => v === null || typeof v === "string";
const invalid = (): never => { throw new ApiError("Invalid minutes review receipt", 502); };
function parseDraft(v: unknown): Draft {
  if (!obj(v) || typeof v.summary !== "string" || !Array.isArray(v.decisions) || !Array.isArray(v.followups) || !Array.isArray(v.removed_followup_ids)) return invalid();
  if (!v.decisions.every((d: unknown) => obj(d) && id(d.id) && typeof d.text === "string" && line(d.source_line)) ||
      !v.followups.every((f: unknown) => obj(f) && id(f.id) && typeof f.task === "string" && nullableText(f.owner) && nullableText(f.due) && (f.status === "open" || f.status === "done") && line(f.task_line) && line(f.owner_line) && line(f.due_line) && Array.isArray(f.reviewer_confirmed) && f.reviewer_confirmed.every((x: unknown) => x === "task" || x === "owner" || x === "due")) ||
      !v.removed_followup_ids.every(id)) return invalid();
  return v as unknown as Draft;
}
function parseAgent(v: unknown): ReviewAgent | null {
  if (v === undefined || v === null) return null;
  if (!obj(v) || !id(v.id) || !id(v.name) || !(v.catalogue === undefined || nullableText(v.catalogue))) return invalid();
  return { id: v.id, name: v.name, catalogue: typeof v.catalogue === "string" ? v.catalogue : null };
}
function parseInfo(v: unknown): Info {
  if (
    !obj(v) ||
    typeof v.can_approve !== "boolean" ||
    (v.draft_status !== undefined && typeof v.draft_status !== "boolean") ||
    (v.agent_required !== undefined && typeof v.agent_required !== "boolean") ||
    !(v.pending === null || (obj(v.pending) && id(v.pending.id) && revision(v.pending.revision)))
  ) return invalid();
  return {
    can_approve: v.can_approve,
    draft_status: v.draft_status === true,
    agent_required: v.agent_required === true,
    agent: parseAgent(v.agent),
    pending: v.pending === null ? null : { id: (v.pending as Record<string, unknown>).id as string, revision: (v.pending as Record<string, unknown>).revision as number, draft: parseDraft((v.pending as Record<string, unknown>).draft) },
  };
}
const lines = (text: string) => text.split(/\r\n?|\n/);
const source = (text: string, n: number | null) => n === null ? null : lines(text)[n - 1] ?? null;

export default function MinutesReview({ scope, record, onApplied, onDirtyChange }: { scope: DisplayScope; record: MeetingRecord; onApplied: (record: MeetingRecord) => void; onDirtyChange: (dirty: boolean) => void }) {
  const { t, locale } = useMinutesText();
  const [info, setInfo] = useState<Info | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [base, setBase] = useState(record);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<MeetingRecord | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [stalePending, setStalePending] = useState(false);
  const [excluded, setExcluded] = useState<Followup[]>([]);
  const [reconfirmTasks, setReconfirmTasks] = useState<string[]>([]);
  const active = useRef(true);
  const requestKey = useRef<string | null>(null);
  const generation = useRef<Generation | null>(null);
  const generationEpoch = useRef(0);
  const generationScope = useRef("");
  const recovery = useRef<DraftRecovery | null>(null);
  const stopRecovery = () => {
    recovery.current?.stop();
    recovery.current = null;
  };
  const [inFlight, setInFlight] = useState(false);
  const [checking, setChecking] = useState(false);
  const [agentRequiredError, setAgentRequiredError] = useState(false);
  const identity = `${scope.installId}:${scope.digest}:${scope.contextId ?? ""}:${record.id}:${record.revision}`;
  if (generationScope.current !== identity) {
    generationScope.current = identity;
    generationEpoch.current++;
  }
  const call = (args: CallArgs["minutes.review"]) => channel.bridge.call<unknown>(scope, "minutes.review", args, { keepAliveOnForbidden: true, keepAliveOnTimeout: true });
  const refreshInfo = async () => {
    setBusy(true); setError(null);
    try {
      const next = parseInfo(await call({ op: "info", record_id: record.id }));
      if (active.current) {
        setInfo(next);
        if (next.agent || !next.agent_required) setAgentRequiredError(false);
      }
    } catch (e) {
      if (active.current) setError(e instanceof Error ? e.message : t("reviewUnavailable"));
    } finally {
      if (active.current) setBusy(false);
    }
  };
  useEffect(() => {
    active.current = true;
    let current = true;
    setAgentRequiredError(false);
    void call({ op: "info", record_id: record.id }).then((v) => {
      if (!current) return;
      const parsed = parseInfo(v);
      setInfo(parsed);
      if (parsed.agent || !parsed.agent_required) setAgentRequiredError(false);
    }).catch((e) => { if (current) setError(e instanceof Error ? e.message : t("reviewUnavailable")); });
    return () => { current = false; active.current = false; };
  }, [record.id, scope.installId, scope.digest, scope.contextId]);
  useEffect(() => {
    generation.current = null;
    setInFlight(false); setChecking(false); setBusy(false);
    return () => {
      generationEpoch.current++;
      stopRecovery();
    };
  }, [identity]);
  useEffect(() => {
    onDirtyChange(!!draft);
    if (!draft) return;
    const leave = channel.ownMinutesLeaveState();
    leave?.publish(true);
    return () => { leave?.release(); onDirtyChange(false); };
  }, [!!draft]);
  const update = (next: Draft) => { requestKey.current = null; setDraft(next); };
  const refreshConflict = async (pending: boolean, valid = () => active.current) => {
    try {
      const current = parseMeetingShowResponse(await channel.bridge.call(scope, "records.show", { record_id: record.id }, { keepAliveOnForbidden: true, keepAliveOnTimeout: true }));
      if (current.id !== record.id) return invalid();
      if (valid()) {
        if (!pending && !draft) { setBase(current); onApplied(current); setError(t("reviewConflict")); generation.current = null; }
        else { setConflict(current); setConfirmed(false); setStalePending(pending); }
      }
    } catch (e) { if (valid()) setError(e instanceof Error ? e.message : t("reviewUnavailable")); }
  };
  const generate = async () => {
    if (busy || recovery.current) return;
    setBusy(true); setError(null); setNotice(null); setAgentRequiredError(false);
    const epoch = generationEpoch.current;
    const current = generation.current ?? { request_id: crypto.randomUUID(), expected_revision: record.revision, record_id: record.id, locale };
    generation.current = current;
    const valid = () => active.current && generationEpoch.current === epoch;
    const accept = (raw: unknown) => {
      if (!obj(raw) || !revision(raw.revision) || raw.revision !== current.expected_revision) return invalid();
      if (raw.state === "pending") return false;
      const next = parseDraft(raw.draft);
      const nextAgent = raw.agent !== undefined ? parseAgent(raw.agent) : undefined;
      if (valid()) {
        setBase(record); setDraft(next); setExcluded([]); setReconfirmTasks([]);
        if (nextAgent !== undefined) setInfo((prev) => prev ? { ...prev, agent: nextAgent } : prev);
        stopRecovery(); generation.current = null; requestKey.current = null; setChecking(false); setInFlight(false);
      }
      return true;
    };
    const fail = async (e: unknown) => {
      if (!valid()) return;
      stopRecovery();
      if (e instanceof ApiError && e.code === "meeting_minutes_agent_profile_required") {
        generation.current = null;
        setAgentRequiredError(true);
        setInfo((prev) => prev ? { ...prev, agent_required: true, agent: null } : prev);
        setError(null);
        setChecking(false);
        setInFlight(false);
        return;
      }
      if (e instanceof ApiError && (e.code === "stale_revision" || e.code === "revision_conflict" || e.code === "conflict")) {
        generation.current = null;
        await refreshConflict(false, valid);
      } else {
        if (!ambiguous(e)) generation.current = null;
        setError(e instanceof Error ? e.message : t("reviewUnavailable"));
      }
      if (valid()) { setChecking(false); setInFlight(false); }
    };
    const startRecovery = () => {
      let timer: number | undefined;
      let delay = FIRST_STATUS_DELAY_MS;
      let inProgress = false;
      let stopped = false;
      const clear = () => {
        window.clearTimeout(timer);
        timer = undefined;
      };
      const canCheck = () => !stopped && valid() && !document.hidden;
      const schedule = () => {
        if (!canCheck()) return;
        timer = window.setTimeout(() => void check(), delay);
        delay = Math.min(delay * 2, MAX_STATUS_DELAY_MS);
      };
      const check = async () => {
        if (!canCheck() || inProgress) return;
        clear();
        inProgress = true;
        setInFlight(true);
        try {
          const raw = await call({ op: "draft_status", ...current });
          if (stopped || !valid() || accept(raw)) return;
        } catch (e) {
          if (stopped || !valid()) return;
          if (!ambiguous(e)) { await fail(e); return; }
        } finally {
          inProgress = false;
          if (!stopped && valid()) setInFlight(false);
        }
        schedule();
      };
      const onVisibilityChange = () => {
        if (document.hidden) clear();
        else void check();
      };
      recovery.current = {
        check,
        stop() {
          stopped = true;
          clear();
          document.removeEventListener("visibilitychange", onVisibilityChange);
        },
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      setChecking(true);
      schedule();
    };
    try {
      const raw = await call({ op: "draft", ...current });
      if (!valid()) return;
      if (!accept(raw)) return invalid();
    } catch (e) {
      if (!valid()) return;
      if (ambiguous(e) && info?.draft_status) startRecovery();
      else await fail(e);
    } finally {
      if (valid()) setBusy(false);
    }
  };
  const submit = async () => {
    if (!draft || !info || busy || conflict) return;
    if (draft.decisions.some((d) => !d.text.trim()) || draft.followups.some((f) => !f.task.trim())) { setError(t("reviewCheckFields")); return; }
    if (draft.followups.some((f) => reconfirmTasks.includes(f.id))) { setError(t("reviewTaskChanged")); return; }
    setBusy(true); setError(null);
    const key = requestKey.current ?? crypto.randomUUID(); requestKey.current = key;
    try {
      const raw = await call({ op: "submit", record_id: record.id, expected_revision: base.revision, request_id: key, draft });
      if (!obj(raw)) return invalid();
      if (raw.state === "applied" && info.can_approve) {
        const updated = parseMeetingShowResponse({ record: raw.record });
        if (updated.id !== record.id || updated.revision <= base.revision) return invalid();
        if (active.current) { setDraft(null); setBase(updated); setInfo({ ...info, pending: null }); setNotice(t("reviewApplied")); onApplied(updated); }
      } else if (raw.state === "pending" && !info.can_approve && id(raw.proposal_id)) {
        const latest = parseInfo(await call({ op: "info", record_id: record.id }));
        if (!latest.pending || latest.pending.id !== raw.proposal_id || latest.pending.revision !== base.revision) return invalid();
        if (active.current) { setInfo(latest); setDraft(null); setExcluded([]); }
      } else return invalid();
    } catch (e) {
      if (e instanceof ApiError && (e.code === "stale_revision" || e.code === "conflict")) await refreshConflict(false);
      else if (active.current) setError(e instanceof Error ? e.message : t("reviewUnavailable"));
    } finally { if (active.current) setBusy(false); }
  };
  const decide = async (decision: "approve" | "decline") => {
    if (!info?.can_approve || !info.pending || busy || (decision === "approve" && (stalePending || info.pending.revision !== record.revision))) return;
    setBusy(true); setError(null);
    try {
      const raw = await call({ op: "decision", record_id: record.id, proposal_id: info.pending.id, decision });
      if (!obj(raw)) return invalid();
      if (decision === "approve" && raw.state === "applied") {
        const updated = parseMeetingShowResponse({ record: raw.record });
        if (updated.id !== record.id || updated.revision <= info.pending.revision) return invalid();
        if (active.current) { onApplied(updated); setBase(updated); setNotice(t("reviewApplied")); }
      } else if (decision === "decline" && raw.state === "declined") {
        if (active.current) setNotice(t("reviewDeclined"));
      } else return invalid();
      if (active.current) { setInfo({ ...info, pending: null }); setConflict(null); setStalePending(false); }
    } catch (e) {
      if (e instanceof ApiError && (e.code === "stale_revision" || e.code === "conflict")) await refreshConflict(true);
      else if (active.current) setError(e instanceof Error ? e.message : t("reviewUnavailable"));
    } finally { if (active.current) setBusy(false); }
  };
  const rebase = () => {
    if (!conflict || !confirmed || !draft) return;
    const changed = (n: number | null) => n !== null && source(base.profile.transcript, n) !== source(conflict.profile.transcript, n);
    update({ ...draft, decisions: draft.decisions.map((d) => changed(d.source_line) ? { ...d, source_line: null } : d), followups: draft.followups.map((f) => {
      const changedFields = (["task", "owner", "due"] as const).filter((field) => changed(f[`${field}_line`]));
      return { ...f, task_line: changed(f.task_line) ? null : f.task_line, owner_line: changed(f.owner_line) ? null : f.owner_line, due_line: changed(f.due_line) ? null : f.due_line, reviewer_confirmed: [...new Set([...f.reviewer_confirmed, ...changedFields])] };
    }) });
    setBase(conflict); setConflict(null); setConfirmed(false);
  };
  const resumeProposal = () => {
    const current = conflict ?? record;
    const pending = info?.pending;
    if (!info || !pending || pending.revision >= current.revision || !confirmed) return;
    setInfo({ ...info, pending: null });
    setBase(current);
    setConflict(null);
    setStalePending(false);
    setConfirmed(false);
    setReconfirmTasks(pending.draft.followups.filter((item) => item.owner !== null || item.due !== null).map((item) => item.id));
    update({
      ...pending.draft,
      decisions: pending.draft.decisions.map((item) => ({ ...item, source_line: null })),
      followups: pending.draft.followups.map((item) => ({ ...item, task_line: null, owner_line: null, due_line: null })),
    });
  };
  const shown = info?.pending?.draft ?? draft;
  const readonly = !!info?.pending;
  const unavailableSource = !!info?.pending && info.pending.revision !== base.revision;
  const missingRequiredAgent = agentRequiredError || (info?.agent_required === true && !info.agent);
  const evidence = (n: number | null, confirmedField = false) => {
    if (unavailableSource) return <span>{t("reviewMissingLine")}</span>;
    if (confirmedField) return <span>{t("reviewConfirmed")}</span>;
    if (n === null) return <span>{t("reviewNoEvidence")}</span>;
    const text = source(base.profile.transcript, n);
    return <details className="mm-review-evidence"><summary>{t("reviewEvidence")} · {t("reviewLine", { line: n })}</summary><blockquote>{text ?? t("reviewMissingLine")}</blockquote></details>;
  };
  const changeFollowup = (f: Followup, field: Field, value: string) => {
    if (!draft) return;
    const next: Followup = { ...f, [field]: field === "task" ? value : value || null, [`${field}_line`]: null, reviewer_confirmed: [...new Set([...f.reviewer_confirmed, field])] };
    if (field === "task") { next.owner_line = null; next.due_line = null; next.reviewer_confirmed = next.reviewer_confirmed.filter((x) => x === "task"); setReconfirmTasks((ids) => [...new Set([...ids, f.id])]); }
    update({ ...draft, followups: draft.followups.map((item) => item.id === f.id ? next : item) });
  };
  return <section className="card mm-review" aria-label={t("reviewTitle")}>
    {error ? <ErrorNotice>{error}</ErrorNotice> : null}{notice ? <Notice>{notice}</Notice> : null}
    {info?.agent ? <p className="mm-review-agent" data-mm-review-agent="bound">{t("reviewAgentBound", { name: info.agent.name })}</p> : null}
    {!info && !error ? <p>{t("reviewWorking")}</p> : null}
    {info && !shown && missingRequiredAgent ? (
      <div className="mm-review-agent-callout" data-mm-review-agent="required">
        <Notice>{t("reviewAgentRequiredTitle")}</Notice>
        <p className="mm-muted-copy">{t("reviewAgentRequiredBody")}</p>
        <div className="mm-review-actions">
          <Button size="sm" variant="secondary" disabled={busy || inFlight} onClick={() => void refreshInfo()}>{t("reviewAgentRecheck")}</Button>
        </div>
      </div>
    ) : null}
    {info && !shown ? <><Button variant="secondary" disabled={busy || inFlight || missingRequiredAgent || !record.profile.transcript.trim()} onClick={() => { if (checking) void recovery.current?.check(); else void generate(); }}>{checking ? t("reviewCheckStatus") : t("reviewDraft")}</Button>{checking ? <p role="status">{t("reviewCheckingStatus")}</p> : null}{!record.profile.transcript.trim() ? <p>{t("reviewNoTranscript")}</p> : null}</> : null}
    {shown ? <>
      <h2>{readonly ? t("reviewPending") : t("reviewTitle")}</h2><p>{readonly ? t("reviewPendingReadOnly") : t("reviewIntro")}</p>
      {unavailableSource ? <div><Notice>{t("reviewConflictPending")}</Notice><strong>{t("reviewAfter")}</strong><pre className="mm-review-transcript">{record.profile.transcript}</pre></div> : null}
      {readonly && (unavailableSource || stalePending) ? <div className="mm-review-actions">
        <label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> {t("reviewReconfirm")}</label>
        <Button variant="secondary" disabled={busy || !confirmed} onClick={resumeProposal}>{t("reviewContinue")}</Button>
      </div> : null}
      {conflict ? <div className="mm-review-conflict"><Notice>{stalePending ? t("reviewConflictPending") : t("reviewConflict")}</Notice><div className="mm-review-compare"><div><strong>{t("reviewBefore")}</strong><pre>{base.profile.transcript}</pre></div><div><strong>{t("reviewAfter")}</strong><pre>{conflict.profile.transcript}</pre></div></div>{!stalePending && draft ? <><label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> {t("reviewReconfirm")}</label><Button variant="secondary" disabled={!confirmed} onClick={rebase}>{t("reviewContinue")}</Button></> : null}</div> : null}
      <h3>{t("reviewUnresolved")}</h3>
      {shown.followups.filter((f) => !f.owner || !f.due).length ? <ul>{shown.followups.filter((f) => !f.owner || !f.due).map((f) => <li key={f.id}>{f.task}: {!f.owner ? t("reviewOwner") : ""}{!f.owner && !f.due ? ", " : ""}{!f.due ? t("reviewDue") : ""} — {t("reviewUnknown")}</li>)}</ul> : <p>—</p>}
      <label className="mm-review-label" htmlFor="mm-review-summary">{t("reviewSummary")}</label>
      {readonly ? <p>{shown.summary}</p> : <SummaryAssist id="mm-review-summary" scope={scope} record={base} transcript={base.profile.transcript} value={shown.summary} readOnly={busy} onChange={(summary) => draft && update({ ...draft, summary })} />}
      <h3>{t("reviewDecisions")}</h3>
      {shown.decisions.map((d) => <div className="mm-review-item" key={d.id}><label>{t("reviewDecisions")}<textarea className="field" value={d.text} readOnly={readonly || busy} onChange={(e) => draft && update({ ...draft, decisions: draft.decisions.map((item) => item.id === d.id ? { ...item, text: e.target.value, source_line: null } : item) })} /></label>{evidence(d.source_line)}{!readonly ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => draft && update({ ...draft, decisions: draft.decisions.filter((item) => item.id !== d.id) })}>{t("reviewRemove")}</Button> : null}</div>)}
      <h3>{t("reviewFollowups")}</h3>
      {[...shown.followups].sort((a, b) => Number(!b.owner || !b.due) - Number(!a.owner || !a.due)).map((f) => <div className="mm-review-item" key={f.id}>
        {(["task", "owner", "due"] as const).map((field) => <div className="mm-review-field" key={field}><label>{t(field === "task" ? "reviewTask" : field === "owner" ? "reviewOwner" : "reviewDue")}<input className="field" value={f[field] ?? ""} readOnly={readonly || busy} placeholder={field === "task" ? undefined : t("reviewUnknown")} onChange={(e) => changeFollowup(f, field, e.target.value)} /></label>{evidence(f[`${field}_line`], f.reviewer_confirmed.includes(field))}</div>)}
        {!readonly && reconfirmTasks.includes(f.id) ? <div><p>{t("reviewTaskChanged")}</p><Button size="sm" variant="secondary" disabled={busy} onClick={() => { if (!draft) return; update({ ...draft, followups: draft.followups.map((item) => item.id === f.id ? { ...item, reviewer_confirmed: [...new Set<Field>([...item.reviewer_confirmed, "owner", "due"])] } : item) }); setReconfirmTasks((ids) => ids.filter((id) => id !== f.id)); }}>{t("reviewConfirmDetails")}</Button></div> : null}
        <span>{f.status === "done" ? t("reviewStatusDone") : t("reviewStatusOpen")}</span>{!readonly ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => { if (!draft) return; setExcluded([...excluded, f]); update({ ...draft, followups: draft.followups.filter((item) => item.id !== f.id), removed_followup_ids: base.profile.followups.some((item) => item.id === f.id) ? [...new Set([...draft.removed_followup_ids, f.id])] : draft.removed_followup_ids }); }}>{t("reviewRemove")}</Button> : null}
      </div>)}
      {shown.removed_followup_ids.length || excluded.length ? <><h3>{t("reviewRemoved")}</h3><ul>{[...new Set([...shown.removed_followup_ids, ...excluded.map((f) => f.id)])].map((removed) => <li key={removed}>{excluded.find((f) => f.id === removed)?.task ?? base.profile.followups.find((f) => f.id === removed)?.task ?? removed}{!readonly && excluded.some((f) => f.id === removed) ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => { const item = excluded.find((f) => f.id === removed); if (!draft || !item) return; update({ ...draft, followups: [...draft.followups, item], removed_followup_ids: draft.removed_followup_ids.filter((id) => id !== removed) }); setExcluded(excluded.filter((f) => f.id !== removed)); }}>{t("reviewRestore")}</Button> : null}</li>)}</ul></> : null}
      <div className="mm-review-actions">{readonly ? info?.can_approve ? <><Button variant="primary" disabled={busy || stalePending || unavailableSource} onClick={() => void decide("approve")}>{t("reviewApprove")}</Button><Button variant="secondary" disabled={busy} onClick={() => void decide("decline")}>{t("reviewDecline")}</Button></> : null : <><Button variant="primary" disabled={busy || !!conflict} onClick={() => void submit()}>{info?.can_approve ? t("reviewApprove") : t("reviewRequest")}</Button><Button variant="secondary" disabled={busy} onClick={() => { setDraft(null); setConflict(null); setExcluded([]); }}>{t("reviewDiscard")}</Button></>}</div>
    </> : null}
  </section>;
}
