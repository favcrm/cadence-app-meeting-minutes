import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { channel } from "../../src/bridge/channel.ts";
import { getScope, resetScopeForTests } from "../../src/bridge/scope.ts";
import {
  createInitialTrackerState,
  formatClock,
  formatWallClockAtOffset,
  reconcileStreamingTranscript,
} from "../../src/features/minutes/liveTranscript.ts";
import {
  deriveGeneratedTitle,
  parseTranscriptLines,
  resolveTitleSubmission,
} from "../../src/features/minutes/model.ts";
import MinutesScreen from "../../src/features/minutes/MinutesScreen.tsx";

beforeAll(() => {
  if (typeof document === "undefined") {
    GlobalRegistrator.register();
  }
});

let mountedRoot = null;
let mountedEl = null;

afterEach(() => {
  if (mountedRoot) {
    mountedRoot.unmount();
    mountedRoot = null;
  }
  if (mountedEl) {
    mountedEl.remove();
    mountedEl = null;
  }
  channel.resetForTests();
  resetScopeForTests();
});

const NONCE = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const DIGEST = "sha256:3333333333333333333333333333333333333333333333333333333333333333";
const INSTALL_ID = "inst-minutes-ui";

function makeRecord(id, overrides = {}) {
  const profile = {
    schema: 1,
    title: "Q4 onboarding sync",
    title_source: "user",
    held_at: "2026-11-10T02:00:00Z",
    duration_seconds: 1800,
    status: "reviewed",
    participants: ["Carmen Leung", "Alex Wong"],
    participants_text: "Carmen Leung, Alex Wong",
    tags: ["q4"],
    summary: "Agreed two-stage onboarding.",
    decisions: [{ id: "dec-1", text: "Use two-stage checklist", quote: null, timestamp: "02:10" }],
    followups: [
      { id: "fup-1", task: "Send welcome template", owner: "Carmen Leung", due: "2026-11-14", status: "open" },
      { id: "fup-2", task: "Verify retry window", owner: null, due: null, status: "open" },
    ],
    transcript: "[02:10] Carmen Leung: Let's use the two-stage checklist.",
    synthetic: true,
    ...(overrides.profile ?? {}),
  };
  return {
    id,
    install_id: INSTALL_ID,
    context_id: "org-ui",
    kind: "meeting",
    revision: overrides.revision ?? 1,
    digest: DIGEST,
    profile,
    history: overrides.history ?? [
      {
        revision: 1,
        operation: "create",
        actor: "user:carmen",
        at: Date.parse("2026-11-10T02:15:00Z"),
        digest: DIGEST,
        before: null,
        after: profile,
        provenance: { method: "screen_form" },
      },
    ],
    history_truncated: false,
  };
}

function setReactValue(el, value) {
  const propKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (propKey && typeof el[propKey]?.onChange === "function") {
    el[propKey].onChange({ target: { value } });
  } else {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for UI condition");
}

function makeAudioSnapshot(overrides = {}) {
  return {
    session_id: "sess-test-1",
    mode: "record",
    phase: "idle",
    held_at: "",
    elapsed_seconds: 0,
    level: 0,
    peak: 0,
    segments_total: 0,
    segments_done: 0,
    segments_in_flight: 0,
    segments_failed: 0,
    no_speech_segments: 0,
    transcript: "",
    error: null,
    ...overrides,
  };
}

function mountWithMockHost({
  records = [],
  route = { section: "all", view: "list", record_id: null, segment_id: null },
  actions = null,
  audioCapture = false,
  onAudioSession = null,
  textAssist = false,
  onTextAssist = null,
  onRecordsList = null,
  initialObservations = [],
  review = false,
  guardRoutes = false,
  refuseRoute = false,
  onCreate = null,
  onReview = null,
} = {}) {
  const rows = [...records];
  let currentRoute = { ...route };
  const calls = [];
  const audioCommands = [];
  let hostPort = null;
  let unsaved = false;
  let audioSnap = makeAudioSnapshot();

  channel.start({
    boot: {
      tag: "minutes",
      bridge_nonce: NONCE,
      generation: 1,
      parent_origin: "http://localhost:3187",
    },
    parent: {
      postMessage(_msg, _origin, transfer) {
        hostPort = transfer[0];
      },
    },
  });

  const emitAudio = (next) => {
    audioSnap = next;
    hostPort.postMessage({ v: 2, op: "audio-session-event", state: next });
  };

  const pushCurrent = (nextRoute = currentRoute, observations = initialObservations) => {
    currentRoute = nextRoute;
    hostPort.postMessage({
      v: 2,
      op: "screen",
      tag: "minutes",
      install_id: INSTALL_ID,
      context_id: "org-ui",
      digest: DIGEST,
      presentation_locale: "en",
      ...(audioCapture ? { audio_capture: 1 } : {}),
      installation: {
        install_id: INSTALL_ID,
        name: "meeting-minutes",
        title: "Meeting minutes",
        version: "0.7.0",
        digest: DIGEST,
        summary: "Meeting minutes",
      },
      actions: actions ?? [
        "records.list",
        "records.show",
        "records.create",
        "records.update",
        "screen.route.patch",
        ...(textAssist ? ["screen.text-assist.v2"] : []),
        ...(review ? ["minutes.review"] : []),
      ],
      route: { ...currentRoute },
      read_observations: observations,
    });
  };

  hostPort.onmessage = (event) => {
    const msg = event.data;
    if (msg?.op === "ready") {
      pushCurrent();
      return;
    }
    if (msg?.op === "leave") {
      unsaved = msg.unsaved;
      return;
    }
    if (msg?.op === "audio-session") {
      audioCommands.push(msg);
      if (onAudioSession) {
        const custom = onAudioSession(msg, { emitAudio, getState: () => audioSnap });
        hostPort.postMessage({
          v: 2,
          op: "audio-session-reply",
          id: msg.id,
          ...custom,
        });
        return;
      }

      if (msg.action === "start") {
        const started = makeAudioSnapshot({
          session_id: "sess-rec-01",
          mode: "record",
          phase: "recording",
          held_at: "2026-11-13T04:00:00Z",
          elapsed_seconds: 12,
          level: 64,
          peak: 82,
          segments_total: 1,
          segments_done: 1,
          transcript: "Ada Lin: Confirm Harbour City launch date next Tuesday.",
        });
        emitAudio(started);
        hostPort.postMessage({ v: 2, op: "audio-session-reply", id: msg.id, ok: true, data: started });
        return;
      }
      if (msg.action === "stop") {
        const stopped = makeAudioSnapshot({
          ...audioSnap,
          phase: "ready",
          held_at: audioSnap.held_at || "2026-11-13T04:00:00Z",
          elapsed_seconds: 125,
          level: 0,
          peak: 0,
          segments_total: 3,
          segments_done: 3,
          no_speech_segments: 1,
          transcript:
            "Ada Lin: Confirm Harbour City launch date next Tuesday.\nMarcus Ho: Staging sign-off finishes Friday.",
        });
        emitAudio(stopped);
        hostPort.postMessage({ v: 2, op: "audio-session-reply", id: msg.id, ok: true, data: stopped });
        return;
      }
      if (msg.action === "upload") {
        const heldAt =
          typeof msg.last_modified === "number" && msg.last_modified > 0
            ? new Date(msg.last_modified).toISOString().replace(/\.\d{3}Z$/, "Z")
            : "2026-11-13T04:00:00Z";
        const uploaded = makeAudioSnapshot({
          session_id: "sess-up-01",
          mode: "upload",
          phase: "ready",
          held_at: heldAt,
          elapsed_seconds: 184,
          segments_total: 2,
          segments_done: 2,
          transcript:
            "Carmen Leung: Upload Harbour City roster.\nAlex Wong: Circulate vendor delivery schedule.",
        });
        emitAudio(uploaded);
        hostPort.postMessage({ v: 2, op: "audio-session-reply", id: msg.id, ok: true, data: uploaded });
        return;
      }
      if (msg.action === "cancel") {
        const idle = makeAudioSnapshot({ session_id: "", phase: "idle", held_at: "" });
        emitAudio(idle);
        hostPort.postMessage({ v: 2, op: "audio-session-reply", id: msg.id, ok: true, data: idle });
        return;
      }
      hostPort.postMessage({ v: 2, op: "audio-session-reply", id: msg.id, ok: true, data: audioSnap });
      return;
    }
    if (msg?.op !== "call") return;
    calls.push({ verb: msg.verb, args: msg.args });
    if (msg.verb === "minutes.review") {
      Promise.resolve(onReview?.(msg.args, rows)).then((reply) => {
        hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ...reply });
      });
      return;
    }
    if (msg.verb === "screen.text-assist.v2") {
      Promise.resolve(onTextAssist?.(msg.args) ?? null).then((data) => {
        hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ok: true, data });
      });
      return;
    }
    if (msg.verb === "records.list") {
      const reply = (outcome) => hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ...outcome });
      if (!onRecordsList?.(msg.args, reply)) {
        reply({ ok: true, data: { records: rows, total: rows.length, truncated: false, next_cursor: null } });
      }
    } else if (msg.verb === "records.show") {
      const found = rows.find((r) => r.id === msg.args.record_id);
      if (!found) {
        hostPort.postMessage({
          v: 2,
          op: "reply",
          id: msg.id,
          ok: false,
          refusal: { code: "not_found", text: "Not found" },
        });
      } else {
        hostPort.postMessage({
          v: 2,
          op: "reply",
          id: msg.id,
          ok: true,
          data: { record: found },
        });
      }
    } else if (msg.verb === "records.create") {
      if (onCreate?.(msg, (outcome) => hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ...outcome }))) return;
      const created = makeRecord(msg.args.record_id, { profile: msg.args.profile, revision: 1 });
      rows.unshift(created);
      hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ok: true, data: { record: created } });
    } else if (msg.verb === "records.update") {
      const idx = rows.findIndex((r) => r.id === msg.args.record_id);
      const updated = makeRecord(msg.args.record_id, {
        profile: msg.args.profile,
        revision: (rows[idx]?.revision ?? 1) + 1,
      });
      if (idx >= 0) rows[idx] = updated;
      hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ok: true, data: { record: updated } });
    } else if (msg.verb === "screen.route.patch") {
      if (refuseRoute || (guardRoutes && unsaved)) {
        hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ok: false, refusal: { code: "conflict", text: "Navigation refused" } });
        return;
      }
      currentRoute = {
        section: msg.args.section ?? currentRoute.section,
        view: msg.args.view ?? currentRoute.view,
        record_id: msg.args.record_id === undefined ? currentRoute.record_id : msg.args.record_id,
        segment_id: null,
      };
      hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ok: true, data: { route: currentRoute } });
      pushCurrent();
    } else {
      hostPort.postMessage({ v: 2, op: "reply", id: msg.id, ok: true, data: {} });
    }
  };
  hostPort.start();

  mountedEl = document.createElement("div");
  document.body.appendChild(mountedEl);
  mountedRoot = createRoot(mountedEl);
  mountedRoot.render(React.createElement(MinutesScreen));

  return { container: mountedEl, calls, audioCommands, emitAudio, rows, pushCurrent, isUnsaved: () => unsaved, getRoute: () => currentRoute };
}

async function flushHostMessages(send) {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await React.act(async () => {
      send();
      // A reply on the same port arrives after the injected replies and PUSHes.
      await channel.call(getScope().scope, "records.show", { record_id: "initial" });
    });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

describe("Meeting list freshness", () => {
  for (const staleKind of ["success", "refusal"]) {
    test(`ignores a superseded search ${staleKind} without replacing the latest cursor`, async () => {
      const pending = new Map();
      const { container, calls } = mountWithMockHost({
        records: [makeRecord("initial")],
        onRecordsList(args, reply) {
          if (!args.query || args.cursor) return false;
          pending.set(args.query, reply);
          return true;
        },
      });
      await waitFor(() => container.querySelector('[data-record-id="initial"]'));
      const search = container.querySelector('input[type="search"]');
      setReactValue(search, "Alpha");
      await waitFor(() => pending.has("Alpha"));
      setReactValue(search, "Beta");
      await waitFor(() => pending.has("Beta"));
      const page = (id, cursor) => ({
        ok: true,
        data: { records: [makeRecord(id)], total: 2, truncated: true, next_cursor: cursor },
      });
      pending.get("Beta")(page("beta", "beta-next"));
      await waitFor(() => container.querySelector('[data-record-id="beta"]'));
      await flushHostMessages(() => pending.get("Alpha")(
        staleKind === "success"
          ? page("alpha", "alpha-next")
          : { ok: false, refusal: { code: "invalid_argument", text: "Old search rejected" } },
      ));
      expect(container.querySelector('[data-record-id="beta"]')).not.toBeNull();
      expect(container.querySelector('[data-record-id="alpha"]')).toBeNull();
      expect(container.textContent).not.toContain("Old search rejected");
      const next = container.querySelector(".mm-pager button:last-child");
      next.click();
      await waitFor(() => calls.some((call) => call.verb === "records.list" && call.args.cursor));
      expect(calls.find((call) => call.verb === "records.list" && call.args.cursor).args).toMatchObject({
        query: "Beta",
        cursor: "beta-next",
      });
    });
  }

  test("refreshes Follow-ups on same-scope navigation even if the host sends a stale cached first page", async () => {
    const initial = makeRecord("initial");
    const { container, calls, rows, pushCurrent } = mountWithMockHost({ records: [initial] });
    await waitFor(() => container.querySelector('[data-record-id="initial"]'));
    const listCallCount = () => calls.filter((call) => call.verb === "records.list").length;
    await flushHostMessages(() => pushCurrent());
    expect(listCallCount()).toBe(1);
    rows[0] = makeRecord("initial", {
      revision: 2,
      profile: { followups: [{ id: "external", task: "Changed by another editor", owner: null, due: null, status: "open" }] },
    });
    const followups = { section: "followups", view: "list", record_id: null, segment_id: null };
    const stale = [{
      operation: "records.list",
      args: { limit: 25 },
      data: { records: [initial], total: 1, truncated: false, next_cursor: null },
    }];
    pushCurrent(followups, stale);
    await waitFor(() => container.textContent.includes("Changed by another editor"));
    expect(listCallCount()).toBe(2);
    await flushHostMessages(() => pushCurrent(followups, stale));
    expect(container.textContent).toContain("Changed by another editor");
    expect(listCallCount()).toBe(2);
  });

  test("uses the initial first-page projection without another list call", async () => {
    const { container, calls } = mountWithMockHost({
      initialObservations: [{
        operation: "records.list",
        args: { limit: 25 },
        data: { records: [makeRecord("projection")], total: 1, truncated: false, next_cursor: null },
      }],
    });
    await waitFor(() => container.querySelector('[data-record-id="projection"]'));
    expect(calls.filter((call) => call.verb === "records.list")).toHaveLength(0);
  });
});

async function openSummaryEditor(options = {}) {
  const record = options.record ?? makeRecord("meeting-assist", { profile: { summary: "", transcript: "會議記錄".repeat(4000) } });
  const host = mountWithMockHost({
    records: [record, makeRecord("unrelated", { profile: { transcript: "unrelated secret" } })],
    route: { section: "all", view: "list", record_id: record.id, segment_id: null },
    ...options,
  });
  await waitFor(() => [...host.container.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Edit minutes"));
  [...host.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Edit minutes").click();
  await waitFor(() => host.container.querySelector("#mm-edit-form"));
  return { ...host, summary: host.container.querySelector(".mm-summary-input") };
}

describe("Executive summary ghost text", () => {
  test("old hosts keep ordinary Tab behavior without assistance calls", async () => {
    const { summary, calls } = await openSummaryEditor();
    summary.focus();
    await new Promise((resolve) => setTimeout(resolve, 550));
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    summary.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(calls.some((call) => call.verb === "screen.text-assist.v2")).toBe(false);
  });

  test("sends only selected record identity, drops stale replies, and inserts only visible ghost on plain Tab", async () => {
    let resolveFirst;
    let requests = 0;
    const { summary, calls, container } = await openSummaryEditor({
      textAssist: true,
      onTextAssist: (args) => {
        if (args.op === "available") return { enabled: true };
        if (args.op !== "request") return null;
        requests += 1;
        if (requests === 1) return new Promise((resolve) => { resolveFirst = () => resolve({ request_id: args.request_id, completion: " stale" }); });
        return { request_id: args.request_id, completion: " next" };
      },
    });
    summary.scrollTop = 70;
    summary.scrollLeft = 8;
    summary.focus();
    await waitFor(() => requests === 1);
    const first = calls.find((call) => call.args.op === "request").args;
    expect(first.context).toEqual({ kind: "minutes_record", record_id: "meeting-assist", revision: 1 });
    expect(first).not.toHaveProperty("source");
    expect(JSON.stringify(first)).not.toContain("會議記錄");
    summary.value = "Draft";
    summary.setSelectionRange(summary.value.length, summary.value.length);
    const propKey = Object.keys(summary).find((key) => key.startsWith("__reactProps$"));
    summary[propKey].onChange({ target: summary, currentTarget: summary });
    await waitFor(() => calls.some((call) => call.args.op === "cancel"));
    resolveFirst();
    await waitFor(() => requests === 2 && calls.some((call) => call.args.op === "request" && call.args.draft === "Draft"));
    await waitFor(() => container.querySelector(".mm-summary-ghost")?.textContent === " next");
    const ghost = container.querySelector(".mm-summary-ghost");
    const rect = { left: 10, top: 10, right: 40, bottom: 20, width: 30, height: 10 };
    summary.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 });
    ghost.getClientRects = () => [rect];
    expect(container.querySelector(".mm-summary-mirror").scrollTop).toBe(70);
    expect(container.querySelector(".mm-summary-mirror").scrollLeft).toBe(8);
    ghost.getClientRects = () => [{ ...rect, bottom: 120 }];
    const clippedTab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    summary.dispatchEvent(clippedTab);
    expect(clippedTab.defaultPrevented).toBe(false);
    ghost.getClientRects = () => [rect];
    const shiftTab = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    summary.dispatchEvent(shiftTab);
    expect(shiftTab.defaultPrevented).toBe(false);
    const composingTab = new KeyboardEvent("keydown", { key: "Tab", isComposing: true, bubbles: true, cancelable: true });
    summary.dispatchEvent(composingTab);
    expect(composingTab.defaultPrevented).toBe(false);
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    summary.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    await waitFor(() => summary.value === "Draft next");
    expect(calls.some((call) => call.verb === "records.update")).toBe(false);
  });

  test("a lost suggestion reply does not prevent saving the edited summary", async () => {
    let replyLate;
    const { summary, calls, container } = await openSummaryEditor({
      record: makeRecord("meeting-assist", { profile: { summary: "", transcript: "Decisions from the synthetic meeting." } }),
      textAssist: true,
      onTextAssist: (args) => {
        if (args.op === "available") return { enabled: true };
        if (args.op === "request") {
          return new Promise((resolve) => {
            replyLate = () => resolve({ request_id: args.request_id, completion: " stale" });
          });
        }
        return null;
      },
    });
    summary.focus();
    await waitFor(() => replyLate);
    await waitFor(() => calls.some((call) => call.args.op === "cancel"), 8500);
    replyLate();
    summary.value = "Manual summary";
    summary.setSelectionRange(summary.value.length, summary.value.length);
    const propKey = Object.keys(summary).find((key) => key.startsWith("__reactProps$"));
    flushSync(() => summary[propKey].onChange({ target: summary, currentTarget: summary }));
    expect(calls.some((call) => call.verb === "records.update")).toBe(false);
    expect(container.querySelector(".mm-summary-ghost")).toBeNull();
    container.querySelector("#mm-edit-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => calls.some((call) => call.verb === "records.update"));
    expect(calls.find((call) => call.verb === "records.update").args.profile.summary).toBe("Manual summary");
  }, 10000);

  test("changing the unsaved transcript retires the ghost and disables requests", async () => {
    const { summary, calls, container } = await openSummaryEditor({
      textAssist: true,
      onTextAssist: (args) => args.op === "available" ? { enabled: true } :
        args.op === "request" ? { request_id: args.request_id, completion: " next" } : null,
    });
    summary.focus();
    await waitFor(() => container.querySelector(".mm-summary-ghost"));
    const transcript = container.querySelector(".mm-mono-textarea");
    setReactValue(transcript, "Unsaved synthetic transcript");
    await waitFor(() => !container.querySelector(".mm-summary-ghost"));
    const requestCount = calls.filter((call) => call.args.op === "request").length;
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(calls.filter((call) => call.args.op === "request")).toHaveLength(requestCount);
  });

  test("an empty persisted transcript never enables assist", async () => {
    const { summary, calls } = await openSummaryEditor({
      record: makeRecord("meeting-assist", { profile: { summary: "", transcript: " " } }),
      textAssist: true,
      onTextAssist: () => ({ enabled: true }),
    });
    summary.focus();
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(calls.some((call) => call.verb === "screen.text-assist.v2")).toBe(false);
  });

  test("Escape dismisses ghost without inserting or saving", async () => {
    const { summary, calls, container } = await openSummaryEditor({
      textAssist: true,
      onTextAssist: (args) => args.op === "available"
        ? { enabled: true }
        : args.op === "request" ? { request_id: args.request_id, completion: " text" } : null,
    });
    summary.focus();
    await waitFor(() => container.querySelector(".mm-summary-ghost"));
    summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await waitFor(() => !container.querySelector(".mm-summary-ghost"));
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    summary.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
    expect(summary.value).toBe("");
    expect(calls.some((call) => call.verb === "records.update")).toBe(false);
  });
});

describe("Meeting minutes domain model & dedicated full-page screen interactions", () => {
  test("derives generated titles from discussion while never overwriting user-set titles", () => {
    expect(
      deriveGeneratedTitle("[00:15] Carmen: Kickoff Q4 retail staffing plan for Harbour City."),
    ).toBe("Kickoff Q4 retail staffing plan for Harbour City");
    expect(
      deriveGeneratedTitle("00:12 林雅婷：確認下星期二前完成海港城快閃店排班與收銀機測試。"),
    ).toBe("確認下星期二前完成海港城快閃店排班與收銀機測試");

    const generated = resolveTitleSubmission({
      typedTitle: "   ",
      transcript: "[02:00] Alex: Finalize winter supplier contract.",
    });
    expect(generated).toEqual({
      title: "Finalize winter supplier contract",
      titleSource: "generated",
    });

    const userLocked = resolveTitleSubmission({
      typedTitle: "",
      transcript: "New transcript line that should not overwrite user title",
      existingTitle: "Board-approved Q4 Kickoff",
      existingTitleSource: "user",
    });
    expect(userLocked).toEqual({
      title: "Board-approved Q4 Kickoff",
      titleSource: "user",
    });

    const lines = parseTranscriptLines("[01:22] Alex Wong: Confirmed cutover window.\nPlain note line");
    expect(lines).toEqual([
      { timestamp: "01:22", speaker: "Alex Wong", text: "Confirmed cutover window." },
      { timestamp: null, speaker: null, text: "Plain note line" },
    ]);
  });

  test("stamps untimestamped streaming audio segments accurately across silent gaps, uploads, and middle retries", () => {
    expect(formatClock(0)).toBe("00:00");
    expect(formatClock(125)).toBe("02:05");
    expect(formatClock(3725)).toBe("01:02:05");
    expect(formatWallClockAtOffset("2026-11-13T04:00:00Z", "00:20", "en")).toMatch(/^\d{2}:00:20$/);

    // Live record mode: segment 0 spoken (00:00), segment 1 silent, segment 2 failed -> segment 3 spoken (00:30), then segment 2 retried -> inserted at 00:20!
    let state = createInitialTrackerState();
    state = reconcileStreamingTranscript(
      state,
      makeAudioSnapshot({
        session_id: "s-rec",
        mode: "record",
        phase: "recording",
        elapsed_seconds: 10,
        segments_total: 1,
        segments_done: 1,
        no_speech_segments: 0,
        transcript: "First spoken segment",
      }),
    );
    expect(state.formattedTranscript).toBe("[00:00] First spoken segment");

    // Segment 1 silent at 20s
    state = reconcileStreamingTranscript(
      state,
      makeAudioSnapshot({
        session_id: "s-rec",
        mode: "record",
        phase: "recording",
        elapsed_seconds: 20,
        segments_total: 2,
        segments_done: 2,
        no_speech_segments: 1,
        transcript: "First spoken segment",
      }),
    );
    expect(state.formattedTranscript).toBe("[00:00] First spoken segment");

    // Segment 2 fails at 30s
    state = reconcileStreamingTranscript(
      state,
      makeAudioSnapshot({
        session_id: "s-rec",
        mode: "record",
        phase: "recording",
        elapsed_seconds: 30,
        segments_total: 3,
        segments_done: 2,
        segments_failed: 1,
        no_speech_segments: 1,
        transcript: "First spoken segment",
      }),
    );

    // Segment 3 succeeds at 40s -> should get [00:30]
    state = reconcileStreamingTranscript(
      state,
      makeAudioSnapshot({
        session_id: "s-rec",
        mode: "record",
        phase: "ready",
        elapsed_seconds: 40,
        segments_total: 4,
        segments_done: 3,
        segments_failed: 1,
        no_speech_segments: 1,
        transcript: "First spoken segment\nFourth segment after failure",
      }),
    );
    expect(state.formattedTranscript).toBe(
      "[00:00] First spoken segment\n[00:30] Fourth segment after failure",
    );

    // Retry re-queues failed segment 2 (segments_failed drops 1 -> 0, in_flight = 1)
    state = reconcileStreamingTranscript(
      state,
      makeAudioSnapshot({
        session_id: "s-rec",
        mode: "record",
        phase: "transcribing",
        elapsed_seconds: 40,
        segments_total: 4,
        segments_done: 3,
        segments_in_flight: 1,
        segments_failed: 0,
        no_speech_segments: 1,
        transcript: "First spoken segment\nFourth segment after failure",
      }),
    );

    // Retried segment 2 completes -> inserted in middle with its exact original [00:20] timestamp!
    state = reconcileStreamingTranscript(
      state,
      makeAudioSnapshot({
        session_id: "s-rec",
        mode: "record",
        phase: "ready",
        elapsed_seconds: 40,
        segments_total: 4,
        segments_done: 4,
        segments_in_flight: 0,
        segments_failed: 0,
        no_speech_segments: 1,
        transcript: "First spoken segment\nRecovered third segment\nFourth segment after failure",
      }),
    );
    expect(state.formattedTranscript).toBe(
      "[00:00] First spoken segment\n[00:20] Recovered third segment\n[00:30] Fourth segment after failure",
    );

    // Upload mode (45s chunks) + passthrough of pre-timestamped lines
    const upState = reconcileStreamingTranscript(
      createInitialTrackerState(),
      makeAudioSnapshot({
        session_id: "s-up",
        mode: "upload",
        phase: "ready",
        elapsed_seconds: 130,
        segments_total: 3,
        segments_done: 3,
        transcript: "Opening remarks\nSecond chunk notes\n[01:35] Explicit timestamp preserved",
      }),
    );
    expect(upState.formattedTranscript).toBe(
      "[00:00] Opening remarks\n[00:45] Second chunk notes\n[01:35] Explicit timestamp preserved",
    );
  });

  test("opens dedicated full-page MeetingDetailPage with underline tabs and supports inline Rename to user title (zero drawers)", async () => {
    const r1 = makeRecord("mtg-user-1", {
      profile: { title: "Q4 onboarding sync", title_source: "user" },
    });
    const r2 = makeRecord("mtg-gen-2", {
      profile: { title: "Harbour City pop-up staffing", title_source: "generated" },
    });

    const { container, calls } = mountWithMockHost({
      records: [r1, r2],
      route: { section: "all", view: "list", record_id: null, segment_id: null },
    });

    await waitFor(() => (container.textContent ?? "").includes("Harbour City pop-up staffing"));
    expect(container.textContent).toContain("your title");
    expect(container.textContent).toContain("from the discussion");

    // Click meeting row link -> routes to dedicated full-page MeetingDetailPage (no drawer).
    const secondCard = [...container.querySelectorAll(".mm-row-link")].find((el) =>
      (el.textContent ?? "").includes("Harbour City pop-up staffing"),
    );
    expect(secondCard).toBeTruthy();
    secondCard.click();

    await waitFor(() => container.querySelector(".mm-detail-page") !== null);
    expect(container.querySelector(".mm-hosted-drawer")).toBeNull();
    expect(container.querySelector(".mm-frame-drawer")).toBeNull();
    expect(container.querySelector(".mm-back-link")?.textContent).toContain("All meetings");

    // Verify 4 underline tabs exist and switch cleanly.
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((el) => el.textContent?.trim());
    expect(tabs.some((t) => t?.startsWith("Summary"))).toBe(true);
    expect(tabs.some((t) => t?.startsWith("Decisions & Follow-ups"))).toBe(true);
    expect(tabs.some((t) => t?.startsWith("Transcript"))).toBe(true);
    expect(tabs.some((t) => t?.startsWith("History"))).toBe(true);

    // Verify full-width 2-column executive result layout, 4 KPI cells, inline digest table & right rail
    expect(container.querySelector(".mm-detail-grid")).not.toBeNull();
    expect(container.querySelectorAll(".mm-result-kpi-cell").length).toBe(4);
    expect(container.querySelector(".mm-digest-card")).not.toBeNull();
    expect(container.querySelector(".mm-result-actions-table")).not.toBeNull();
    expect(container.querySelectorAll(".mm-participant-chip").length).toBe(2);

    // Clicking decision [02:10] evidence pill jumps to Transcript tab & highlights cited row
    const jumpBtn = container.querySelector(".mm-ts-pill-jump");
    expect(jumpBtn?.textContent?.trim()).toBe("02:10");
    jumpBtn.click();

    await waitFor(() => container.querySelector(".mm-transcript-panel-card") !== null);
    const highlightedRow = container.querySelector('.mm-transcript-line[data-highlighted="true"]');
    expect(highlightedRow).not.toBeNull();
    expect(highlightedRow?.getAttribute("data-ts-key")).toBe("02:10");
    expect(highlightedRow?.textContent).toContain("Cited in decision: Use two-stage checklist");

    // Search filter highlights matches with <mark>
    const filterInput = container.querySelector(".mm-transcript-search-input");
    setReactValue(filterInput, "checklist");
    await waitFor(() => container.querySelector("mark.mm-search-mark") !== null);
    expect(container.querySelector("mark.mm-search-mark")?.textContent?.toLowerCase()).toBe("checklist");

    const renameBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Rename",
    );
    expect(renameBtn).toBeTruthy();
    renameBtn.click();

    await waitFor(() => container.querySelector(".mm-rename-box") !== null);
    const renameForm = container.querySelector(".mm-rename-box");
    const input = renameForm.querySelector("input");
    setReactValue(input, "Harbour City Pop-up Final Plan");
    await waitFor(() => input.value === "Harbour City Pop-up Final Plan");
    const saveBtn = [...renameForm.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Save title",
    );
    saveBtn.click();

    await waitFor(() => calls.some((c) => c.verb === "records.update"));
    const updateCall = calls.find((c) => c.verb === "records.update");
    expect(updateCall.args.profile.title).toBe("Harbour City Pop-up Final Plan");
    expect(updateCall.args.profile.title_source).toBe("user");
    expect(updateCall.args.consent_provenance).toEqual({ method: "inline_rename" });
  });

  test("clears the leave guard before navigating to the saved meeting", async () => {
    const { container, calls, rows, isUnsaved, getRoute } = mountWithMockHost({
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      guardRoutes: true,
    });
    await waitFor(() => container.querySelector("#mm-create-form"));
    const form = container.querySelector("#mm-create-form");
    setReactValue(form.querySelector(".mm-mono-textarea"), "Ada: Review the draft.");
    await waitFor(isUnsaved);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => container.querySelector(".mm-detail-page"));
    expect(calls.filter((call) => call.verb === "records.create")).toHaveLength(1);
    expect(calls.find((call) => call.verb === "screen.route.patch").args.record_id).toBe(rows[0].id);
    expect(getRoute()).toEqual({ section: "all", view: "list", record_id: rows[0].id, segment_id: null });
    expect(isUnsaved()).toBe(false);
    expect(container.textContent).toContain("Review the draft");
  });

  test("keeps the draft guarded while creation is pending or refused", async () => {
    let replyCreate;
    const { container, calls, isUnsaved } = mountWithMockHost({
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      guardRoutes: true,
      onCreate: (_msg, reply) => { replyCreate = reply; return true; },
    });
    await waitFor(() => container.querySelector("#mm-create-form"));
    const form = container.querySelector("#mm-create-form");
    setReactValue(form.querySelector(".mm-mono-textarea"), "Ada: Review the draft.");
    await waitFor(isUnsaved);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => replyCreate);
    expect(calls.filter((call) => call.verb === "records.create")).toHaveLength(1);
    expect(isUnsaved()).toBe(true);
    replyCreate({ ok: false, refusal: { code: "conflict", text: "Save refused" } });
    await waitFor(() => container.textContent.includes("Save refused"));
    expect(isUnsaved()).toBe(true);
    expect(container.querySelector("#mm-create-form")).toBeTruthy();
    expect(calls.some((call) => call.verb === "screen.route.patch")).toBe(false);
  });

  test("opens the saved record locally when the host refuses the route", async () => {
    const { container, rows, isUnsaved } = mountWithMockHost({
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      refuseRoute: true,
    });
    await waitFor(() => container.querySelector("#mm-create-form"));
    const form = container.querySelector("#mm-create-form");
    setReactValue(form.querySelector(".mm-mono-textarea"), "Ada: Review the draft.");
    await waitFor(isUnsaved);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitFor(() => container.querySelector(".mm-detail-page"));
    expect(rows).toHaveLength(1);
    expect(container.textContent).toContain("Review the draft");
  });

  test("creates minutes on dedicated NewMeetingPage (section=new) with Paste transcript fallback and opens full-page MeetingDetailPage", async () => {
    const { container, calls } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: false,
    });

    await waitFor(() => container.querySelector(".mm-new-page") !== null);
    const createForm = container.querySelector("#mm-create-form");
    expect(createForm).toBeTruthy();

    const optionalDetails = createForm.querySelector("details.mm-optional-settings");
    expect(optionalDetails).toBeTruthy();
    expect(optionalDetails.hasAttribute("open")).toBe(false);
    expect(optionalDetails.textContent).toContain("Untitled meeting (named from discussion)");
    expect(optionalDetails.textContent).toContain("No attendees listed");
    expect(createForm.querySelector(".mm-wire-meter")).toBeNull();

    const transcriptArea = createForm.querySelector(".mm-mono-textarea");
    setReactValue(
      transcriptArea,
      "[00:30] Priya Nair: Finalize Q1 partner SLA terms before next Tuesday.",
    );
    await waitFor(() => transcriptArea.value.includes("Finalize Q1 partner SLA terms"));

    expect(optionalDetails.querySelector(".mm-optional-summary-title")?.textContent).toBe(
      "Finalize Q1 partner SLA terms before next Tuesday",
    );

    createForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitFor(() => calls.some((c) => c.verb === "records.create"));
    const createCall = calls.find((c) => c.verb === "records.create");
    expect(createCall.args.profile.title).toBe(
      "Finalize Q1 partner SLA terms before next Tuesday",
    );
    expect(createCall.args.profile.title_source).toBe("generated");
    expect(createCall.args.profile.status).toBe("draft");
    expect(createCall.args.profile.duration_seconds).toBeNull();

    // Routes directly to dedicated full-page MeetingDetailPage -> Edit minutes opens full-page MeetingEditForm.
    await waitFor(() => container.querySelector(".mm-detail-page") !== null);
    const editBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Edit minutes",
    );
    expect(editBtn).toBeTruthy();
    editBtn.click();

    await waitFor(() => container.querySelector("#mm-edit-form") !== null);
    const addFollowupBtn = [...container.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("Add follow-up"),
    );
    addFollowupBtn.click();
    await waitFor(() => container.querySelectorAll(".mm-subeditor-card").length >= 1);

    const followupTaskInput = container.querySelector(".mm-subeditor-card input");
    setReactValue(followupTaskInput, "Circulate redlined SLA appendix");
    await waitFor(() => followupTaskInput.value === "Circulate redlined SLA appendix");

    const editForm = container.querySelector("#mm-edit-form");
    editForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitFor(() => calls.some((c) => c.verb === "records.update"));
    const updateCall = calls.find((c) => c.verb === "records.update");
    expect(updateCall.args.profile.followups).toEqual([
      expect.objectContaining({
        task: "Circulate redlined SLA appendix",
        owner: null,
        due: null,
        status: "open",
      }),
    ]);
  });

  test("counts and preserves the full over-budget transcript on create and edit", async () => {
    const { container, calls } = mountWithMockHost({
      route: { section: "new", view: "list", record_id: null, segment_id: null },
    });
    const original = "會".repeat(96_000);
    const complete = `${original}\n[29:57] 唔好發送。`;
    const medium = "a".repeat(64_000);

    async function refuseOversizeThenSave(form, verb) {
      const transcript = form.querySelector("textarea.mm-mono-textarea");
      setReactValue(transcript, original);
      const meter = () => form.querySelector(".mm-wire-meter")?.textContent ?? "";
      await waitFor(() => meter().includes("288") && meter().includes("131072"));
      const before = meter();
      setReactValue(transcript, complete);
      await waitFor(() => transcript.value === complete);
      expect(meter()).not.toBe(before);

      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitFor(() => form.textContent.includes("Nothing was saved"));
      expect(transcript.value).toBe(complete);
      expect(calls.filter((call) => call.verb === verb)).toEqual([]);

      // 64 KiB exceeds the old 48 KiB cap but fits within the 128 KiB record budget.
      setReactValue(transcript, medium);
      await waitFor(() => transcript.value === medium && !meter());
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitFor(() => calls.some((call) => call.verb === verb));
      expect(calls.find((call) => call.verb === verb).args.profile.transcript).toBe(medium);
    }

    await waitFor(() => container.querySelector("#mm-create-form") !== null);
    await refuseOversizeThenSave(container.querySelector("#mm-create-form"), "records.create");
    const editButton = () =>
      [...container.querySelectorAll("button")].find((button) => button.textContent.trim() === "Edit minutes");
    await waitFor(editButton);
    editButton().click();
    await waitFor(() => container.querySelector("#mm-edit-form") !== null);
    await refuseOversizeThenSave(container.querySelector("#mm-edit-form"), "records.update");
  });

  test("renders Follow-ups section with Unassigned/No due date honesty and navigates back to Follow-ups from detail page", async () => {
    const r1 = makeRecord("mtg-1");
    const { container } = mountWithMockHost({
      records: [r1],
      route: { section: "followups", view: "list", record_id: null, segment_id: null },
    });

    await waitFor(() => (container.textContent ?? "").includes("Verify retry window"));
    expect(container.textContent).toContain("Unassigned");
    expect(container.textContent).toContain("No due date");

    const openMeetingLink = container.querySelector(".mm-row-link");
    expect(openMeetingLink).toBeTruthy();
    openMeetingLink.click();

    await waitFor(() => container.querySelector(".mm-detail-page") !== null);
    expect(container.querySelector(".mm-back-link")?.textContent).toContain("Follow-ups");
  });

  test("renders ErrorNotice immediately instead of hanging on loading when initial scope push is refused", async () => {
    let hostPort = null;
    channel.start({
      boot: {
        tag: "minutes",
        bridge_nonce: NONCE,
        generation: 9,
        parent_origin: "http://localhost:3187",
      },
      parent: {
        postMessage(_msg, _origin, transfer) {
          hostPort = transfer[0];
        },
      },
    });

    mountedEl = document.createElement("div");
    document.body.appendChild(mountedEl);
    mountedRoot = createRoot(mountedEl);
    mountedRoot.render(React.createElement(MinutesScreen));

    await waitFor(() => (mountedEl.textContent ?? "").includes("Reading meetings…"));

    const readyPromise = new Promise((resolve) => {
      hostPort.onmessage = (event) => {
        if (event.data?.op === "ready") resolve(event.data);
      };
    });
    hostPort.start();
    await readyPromise;

    hostPort.postMessage({
      v: 2,
      op: "screen",
      tag: "minutes",
      install_id: INSTALL_ID,
      context_id: "org-ui",
      digest: DIGEST,
      presentation_locale: "en",
      installation: {
        install_id: INSTALL_ID,
        name: "foreign-app",
        title: "Foreign",
        version: "0.7.0",
        digest: DIGEST,
        summary: "Foreign",
      },
      actions: ["records.list"],
      route: { section: "all", view: "list", record_id: null, segment_id: null },
      read_observations: [],
    });

    await waitFor(() =>
      (mountedEl.textContent ?? "").includes("Invalid screen scope projection"),
    );
    expect(mountedEl.textContent).not.toContain("Reading meetings…");
  });

  test("streams inline Live recording via screen-audio.v2 with VoiceLevelMeter and saves in 1 click via End meeting & save", async () => {
    const { container, calls, audioCommands } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: true,
    });

    await waitFor(() => container.querySelector("#mm-btn-start-recording") !== null);
    const createForm = container.querySelector("#mm-create-form");
    expect(createForm).toBeTruthy();

    // Zero upfront text inputs: optional Title & Attendees stay collapsed inside <details>.
    const optionalDetails = createForm.querySelector("details.mm-optional-settings");
    expect(optionalDetails.hasAttribute("open")).toBe(false);

    // 1-click Start recording -> streams voice level meter + live transcript inline (zero modal).
    const startBtn = container.querySelector("#mm-btn-start-recording");
    expect(startBtn.textContent?.trim()).toBe("Start recording");
    startBtn.click();

    await waitFor(() => container.querySelector("#mm-btn-end-and-save") !== null);
    expect(audioCommands[0].action).toBe("start");
    expect(audioCommands[0].language).toBe("");

    const meter = container.querySelector('[role="meter"]');
    expect(meter?.getAttribute("aria-valuenow")).toBe("64");
    expect(container.querySelector(".mm-live-transcript-text")?.textContent).toContain(
      "Confirm Harbour City launch date next Tuesday",
    );
    const livePills = [...container.querySelectorAll(".mm-live-ts-pill")].map((el) =>
      el.textContent?.trim(),
    );
    expect(livePills[0]).toBe("00:00");

    // 1-click End meeting & save -> sends stop, persists timestamped transcript, duration_seconds & held_at, opens MeetingDetailPage!
    const endAndSaveBtn = container.querySelector("#mm-btn-end-and-save");
    endAndSaveBtn.click();

    await waitFor(() => calls.some((c) => c.verb === "records.create"));
    expect(audioCommands.some((cmd) => cmd.action === "stop")).toBe(true);
    const createCall = calls.find((c) => c.verb === "records.create");
    expect(createCall.args.profile.title).toBe("Confirm Harbour City launch date next Tuesday");
    expect(createCall.args.profile.title_source).toBe("generated");
    expect(createCall.args.profile.duration_seconds).toBe(125);
    expect(createCall.args.profile.held_at).toBe("2026-11-13T04:00:00Z");
    expect(createCall.args.profile.transcript).toBe(
      "[00:00] Ada Lin: Confirm Harbour City launch date next Tuesday.\n[00:20] Marcus Ho: Staging sign-off finishes Friday.",
    );

    await waitFor(() => container.querySelector(".mm-detail-page") !== null);
  });

  for (const mode of ["record", "upload"]) {
    test(`incomplete ${mode} transcript cannot save until the missing segment is recovered`, async () => {
      const { container, calls, audioCommands } = mountWithMockHost({
        route: { section: "new", view: "list", record_id: null, segment_id: null },
        audioCapture: true,
        onAudioSession({ action }, { emitAudio }) {
          const recovered = action === "retry";
          const recording = action === "start";
          const snap = makeAudioSnapshot({
            mode,
            phase: recording ? "recording" : "ready",
            held_at: "2026-11-18T03:15:00Z",
            elapsed_seconds: recording ? 10 : 12,
            segments_total: recording ? 1 : 2,
            segments_done: recovered ? 2 : 1,
            segments_failed: recording || recovered ? 0 : 1,
            transcript: recovered
              ? "Send the draft.\nOnly after QA signs off."
              : "Send the draft.",
          });
          emitAudio(snap);
          return { ok: true, data: snap };
        },
      });

      if (mode === "record") {
        await waitFor(() => container.querySelector("#mm-btn-start-recording"));
        container.querySelector("#mm-btn-start-recording").click();
        await waitFor(() => container.querySelector("#mm-btn-stop-review"));
        container.querySelector("#mm-btn-stop-review").click();
      } else {
        await waitFor(() => container.querySelector("#mm-tab-mode-upload"));
        container.querySelector("#mm-tab-mode-upload").click();
        await waitFor(() => container.querySelector("#mm-audio-file-input"));
        const input = container.querySelector("#mm-audio-file-input");
        const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
        await input[props].onChange({ target: { files: [new File(["audio"], "fixture.wav")] } });
      }

      const retry = () => container.querySelector("#mm-btn-retry-segments");
      const save = () => container.querySelector("#mm-btn-save-minutes");
      await waitFor(() => retry() && !retry().disabled && save());
      expect(container.textContent).toContain("Transcript incomplete");
      expect(container.textContent).toContain("Send the draft.");
      expect(save().disabled).toBe(true);
      expect(container.textContent).toContain("Retry the failed segments before saving.");
      const form = container.querySelector("#mm-create-form");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      if (mode === "upload") {
        expect(container.querySelector("#mm-btn-choose-audio-file").disabled).toBe(true);
        const dropzone = container.querySelector(".mm-upload-dropzone");
        const props = Object.keys(dropzone).find((key) => key.startsWith("__reactProps$"));
        dropzone[props].onDrop({
          preventDefault() {},
          dataTransfer: { files: [new File(["replacement"], "replacement.wav")] },
        });
        expect(audioCommands.filter((command) => command.action === "upload")).toHaveLength(1);
      }

      retry().click();
      await waitFor(() => save() && !save().disabled && !retry());
      expect(calls.some((call) => call.verb === "records.create")).toBe(false);
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitFor(() => calls.some((call) => call.verb === "records.create"));
      const saved = calls.find((call) => call.verb === "records.create").args.profile.transcript;
      expect(saved).toContain("Send the draft.");
      expect(saved).toContain("Only after QA signs off.");
    });
  }

  test("uploads multi-format audio file via screen-audio.v2 with structured 45s timestamps and preserves file.lastModified as held_at", async () => {
    const { container, calls, audioCommands } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: true,
    });

    await waitFor(() => container.querySelector("#mm-tab-mode-upload") !== null);
    container.querySelector("#mm-tab-mode-upload").click();

    await waitFor(() => container.querySelector("#mm-audio-file-input") !== null);
    const input = container.querySelector("#mm-audio-file-input");
    const lastModifiedMs = Date.parse("2026-11-12T09:30:00Z");
    const file = new File([new Uint8Array([1, 2, 3, 4, 5, 6])], "standup.m4a", {
      type: "audio/mp4",
      lastModified: lastModifiedMs,
    });

    const propKey = Object.keys(input).find((k) => k.startsWith("__reactProps$"));
    await input[propKey].onChange({ target: { files: [file] } });

    await waitFor(() =>
      (container.querySelector(".mm-live-transcript-card")?.textContent ?? "").includes(
        "Upload Harbour City roster",
      ),
    );
    const uploadTsPills = [...container.querySelectorAll(".mm-live-ts-pill")].map((el) =>
      el.textContent?.trim(),
    );
    expect(uploadTsPills).toEqual(["00:00", "00:45"]);

    // Toggle inline raw text editor and verify timestamped text is editable
    container.querySelector("#mm-btn-toggle-transcript-edit").click();
    await waitFor(() =>
      container.querySelector(".mm-mono-textarea")?.value.includes("[00:45] Alex Wong"),
    );

    const uploadCmd = audioCommands.find((cmd) => cmd.action === "upload");
    expect(uploadCmd).toBeTruthy();
    expect(uploadCmd.file_name).toBe("standup.m4a");
    expect(uploadCmd.last_modified).toBe(lastModifiedMs);

    const createForm = container.querySelector("#mm-create-form");
    createForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitFor(() => calls.some((c) => c.verb === "records.create"));
    const createCall = calls.find((c) => c.verb === "records.create");
    expect(createCall.args.profile.duration_seconds).toBe(184);
    expect(createCall.args.profile.held_at).toBe("2026-11-12T09:30:00Z");
    expect(createCall.args.profile.transcript).toBe(
      "[00:00] Carmen Leung: Upload Harbour City roster.\n[00:45] Alex Wong: Circulate vendor delivery schedule.",
    );
  });

  test("prefills NewMeetingPage title, language, and capture mode from route.params", async () => {
    const { container } = mountWithMockHost({
      records: [],
      route: {
        section: "new",
        view: "list",
        record_id: null,
        segment_id: null,
        params: { title: "Weekly Sync", language: "zh", mode: "upload" },
      },
      audioCapture: true,
    });

    await waitFor(() => container.querySelector(".mm-upload-dropzone") !== null);
    const titleInput = container.querySelector('.mm-optional-settings input[type="text"]');
    expect(titleInput?.value).toBe("Weekly Sync");
    const langSelect = container.querySelector('[aria-label="Speech language"]');
    const langValue =
      langSelect instanceof HTMLSelectElement ? langSelect.value : langSelect?.textContent;
    expect(langValue).toContain("zh".startsWith("z") && langSelect instanceof HTMLSelectElement ? "zh" : "Chinese");
    expect(container.querySelector("#mm-btn-choose-audio-file")).toBeTruthy();
  });

  test("normalizes yue and yue-HK route.params to zh-HK and sends zh-HK on audio start", async () => {
    for (const rawLang of ["zh-HK", "yue", "yue-HK"]) {
      const { container, audioCommands } = mountWithMockHost({
        records: [],
        route: {
          section: "new",
          view: "list",
          record_id: null,
          segment_id: null,
          params: { title: "Cantonese Sync", language: rawLang, mode: "record" },
        },
        audioCapture: true,
      });

      await waitFor(() => container.querySelector("#mm-btn-start-recording") !== null);
      const langSelect = container.querySelector('[aria-label="Speech language"]');
      const langValue =
        langSelect instanceof HTMLSelectElement ? langSelect.value : langSelect?.textContent;
      expect(langValue).toContain(langSelect instanceof HTMLSelectElement ? "zh-HK" : "Cantonese (HK)");

      container.querySelector("#mm-btn-start-recording").click();
      await waitFor(() => audioCommands.some((c) => c.action === "start"));
      expect(audioCommands.find((c) => c.action === "start").language).toBe("zh-HK");

      mountedRoot.unmount();
      mountedRoot = null;
      mountedEl.remove();
      mountedEl = null;
      channel.resetForTests();
      resetScopeForTests();
    }
  });

  test("checkpoints live recording incrementally, preserves user title lock, and updates the same draft on End & save", async () => {
    const { container, calls, emitAudio } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: true,
      onAudioSession(msg, { emitAudio: emit, getState }) {
        if (msg.action === "start") {
          const started = makeAudioSnapshot({
            session_id: "sess-ckpt-1",
            mode: "record",
            phase: "recording",
            held_at: "2026-11-13T04:00:00Z",
            elapsed_seconds: 16,
            segments_total: 1,
            segments_done: 1,
            transcript: "Ada Lin: First checkpoint line.",
          });
          emit(started);
          return { ok: true, data: started };
        }
        if (msg.action === "pause") {
          const paused = makeAudioSnapshot({
            ...getState(),
            phase: "paused",
            elapsed_seconds: 25,
            segments_total: 2,
            segments_done: 2,
            transcript: "Ada Lin: First checkpoint line.\nMarcus Ho: Second paused checkpoint line.",
          });
          emit(paused);
          return { ok: true, data: paused };
        }
        if (msg.action === "stop") {
          const stopped = makeAudioSnapshot({
            ...getState(),
            phase: "ready",
            elapsed_seconds: 40,
            segments_total: 2,
            segments_done: 2,
            transcript: "Ada Lin: First checkpoint line.\nMarcus Ho: Final stop line.",
          });
          emit(stopped);
          return { ok: true, data: stopped };
        }
        return { ok: true, data: getState() };
      },
    });

    await waitFor(() => container.querySelector("#mm-btn-start-recording") !== null);
    const titleInput = container.querySelector('.mm-optional-settings input[type="text"]');
    setReactValue(titleInput, "Founder Standup");
    await waitFor(() => titleInput.value === "Founder Standup");

    container.querySelector("#mm-btn-start-recording").click();
    await waitFor(() => calls.some((c) => c.verb === "records.create"));
    const draftCreates = calls.filter((c) => c.verb === "records.create");
    expect(draftCreates).toHaveLength(1);
    const draftId = draftCreates[0].args.record_id;
    expect(draftCreates[0].args.profile.status).toBe("draft");
    expect(draftCreates[0].args.profile.title).toBe("Founder Standup");
    expect(draftCreates[0].args.profile.title_source).toBe("user");
    await waitFor(() => container.querySelector('.mm-draft-badge[data-state="saved"]') !== null);

    // Clearing the title after user lock must still preserve title_source="user" on subsequent checkpoint updates.
    const liveTitleInput = container.querySelector('.mm-inline-context-card input[type="text"]');
    setReactValue(liveTitleInput, "");
    await waitFor(() => liveTitleInput.value === "");

    const pauseBtn = [...container.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("Pause"),
    );
    expect(pauseBtn).toBeTruthy();
    pauseBtn.click();
    await waitFor(() => calls.some((c) => c.verb === "records.update"));
    const firstUpdate = calls.find((c) => c.verb === "records.update");
    expect(firstUpdate.args.record_id).toBe(draftId);
    expect(firstUpdate.args.expected_revision).toBe(1);
    expect(firstUpdate.args.profile.title).toBe("Founder Standup");
    expect(firstUpdate.args.profile.title_source).toBe("user");

    // Emit another live segment (< 15s interval) and finish with End meeting & save.
    emitAudio(
      makeAudioSnapshot({
        session_id: "sess-ckpt-1",
        mode: "record",
        phase: "recording",
        held_at: "2026-11-13T04:00:00Z",
        elapsed_seconds: 30,
        segments_total: 2,
        segments_done: 2,
        transcript: "Ada Lin: First checkpoint line.\nMarcus Ho: Second paused checkpoint line.",
      }),
    );
    await waitFor(() => container.querySelector("#mm-btn-end-and-save") !== null);
    container.querySelector("#mm-btn-end-and-save").click();

    await waitFor(() => container.querySelector(".mm-detail-page") !== null);
    expect(calls.filter((c) => c.verb === "records.create")).toHaveLength(1);
    const updates = calls.filter((c) => c.verb === "records.update");
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const finalUpdate = updates.at(-1);
    expect(finalUpdate.args.record_id).toBe(draftId);
    expect(finalUpdate.args.expected_revision).toBe(2);
    expect(finalUpdate.args.profile.title).toBe("Founder Standup");
    expect(finalUpdate.args.profile.title_source).toBe("user");
  });

  test("surfaces non-silent draft save error state when live checkpoint exceeds the 128 KiB wire budget", async () => {
    const { container, calls } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: true,
      onAudioSession(msg, { emitAudio: emit, getState }) {
        if (msg.action === "start") {
          const started = makeAudioSnapshot({
            session_id: "sess-over-budget-1",
            mode: "record",
            phase: "recording",
            held_at: "2026-11-13T04:00:00Z",
            elapsed_seconds: 16,
            segments_total: 1,
            segments_done: 1,
            transcript: "Ada Lin: Opening line saved safely.",
          });
          emit(started);
          return { ok: true, data: started };
        }
        if (msg.action === "pause") {
          const oversized = `Ada Lin: Opening line saved safely.\n${"x".repeat(132_000)}`;
          const paused = makeAudioSnapshot({
            ...getState(),
            phase: "paused",
            elapsed_seconds: 40,
            segments_total: 2,
            segments_done: 2,
            transcript: oversized,
          });
          emit(paused);
          return { ok: true, data: paused };
        }
        return { ok: true, data: getState() };
      },
    });

    await waitFor(() => container.querySelector("#mm-btn-start-recording") !== null);
    container.querySelector("#mm-btn-start-recording").click();
    await waitFor(() => container.querySelector('.mm-draft-badge[data-state="saved"]') !== null);
    expect(calls.filter((c) => c.verb === "records.create")).toHaveLength(1);

    const pauseBtn = [...container.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("Pause"),
    );
    expect(pauseBtn).toBeTruthy();
    pauseBtn.click();

    await waitFor(() => container.querySelector('.mm-draft-badge[data-state="error"]') !== null);
    expect(container.querySelector('.mm-draft-badge[data-state="saved"]')).toBeNull();
    expect(container.textContent).toContain("Draft save paused");
    expect(container.textContent).toContain("131072");
    expect(calls.filter((c) => c.verb === "records.update")).toHaveLength(0);
  });

  test("archives an auto-saved draft when discarding a live recording session", async () => {
    const { container, calls } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: true,
      onAudioSession(msg, { emitAudio: emit, getState }) {
        if (msg.action === "start") {
          const started = makeAudioSnapshot({
            session_id: "sess-discard-1",
            mode: "record",
            phase: "recording",
            held_at: "2026-11-13T04:00:00Z",
            elapsed_seconds: 18,
            segments_total: 1,
            segments_done: 1,
            transcript: "Ada Lin: Draft line before discard.",
          });
          emit(started);
          return { ok: true, data: started };
        }
        if (msg.action === "stop") {
          const stopped = makeAudioSnapshot({
            ...getState(),
            phase: "ready",
            segments_done: 1,
            segments_total: 1,
          });
          emit(stopped);
          return { ok: true, data: stopped };
        }
        if (msg.action === "cancel") {
          const idle = makeAudioSnapshot({ session_id: "", phase: "idle", held_at: "" });
          emit(idle);
          return { ok: true, data: idle };
        }
        return { ok: true, data: getState() };
      },
    });

    await waitFor(() => container.querySelector("#mm-btn-start-recording") !== null);
    container.querySelector("#mm-btn-start-recording").click();
    await waitFor(() => calls.some((c) => c.verb === "records.create"));
    const draftId = calls.find((c) => c.verb === "records.create").args.record_id;

    container.querySelector("#mm-btn-stop-review").click();
    await waitFor(() => container.querySelector("#mm-btn-save-minutes") !== null);
    const discardBtn = [...container.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("Record again"),
    );
    expect(discardBtn).toBeTruthy();
    discardBtn.click();

    await waitFor(() =>
      calls.some((c) => c.verb === "records.update" && c.args.profile?.status === "archived"),
    );
    const archiveCall = calls.find(
      (c) => c.verb === "records.update" && c.args.profile?.status === "archived",
    );
    expect(archiveCall.args.record_id).toBe(draftId);
    expect(archiveCall.args.expected_revision).toBe(1);
  });

  test("shows Canvas read-only edit hint on section=new without create rights, and tracks live scroll jump pill", async () => {
    const readOnlyHost = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      actions: ["records.list", "records.show", "screen.route.patch"],
    });
    await waitFor(() => readOnlyHost.container.querySelector("[data-mm-readonly-hint]") !== null);
    expect(readOnlyHost.container.textContent).toContain("Edit here");
    mountedRoot.unmount();
    mountedRoot = null;
    mountedEl.remove();
    mountedEl = null;
    channel.resetForTests();
    resetScopeForTests();

    const { container, emitAudio } = mountWithMockHost({
      records: [],
      route: { section: "new", view: "list", record_id: null, segment_id: null },
      audioCapture: true,
    });
    await waitFor(() => container.querySelector("#mm-btn-start-recording") !== null);
    container.querySelector("#mm-btn-start-recording").click();
    await waitFor(() => container.querySelector(".mm-live-transcript-scroll") !== null);

    const scrollEl = container.querySelector(".mm-live-transcript-scroll");
    Object.defineProperty(scrollEl, "scrollHeight", { value: 400, configurable: true });
    Object.defineProperty(scrollEl, "clientHeight", { value: 160, configurable: true });

    emitAudio(
      makeAudioSnapshot({
        session_id: "sess-rec-01",
        mode: "record",
        phase: "recording",
        held_at: "2026-11-13T04:00:00Z",
        elapsed_seconds: 8,
        segments_total: 2,
        segments_done: 2,
        transcript:
          "Ada Lin: Confirm Harbour City launch date next Tuesday.\nMarcus Ho: Share venue floorplan.",
      }),
    );
    await waitFor(() => scrollEl.scrollTop === 400);

    // User scrolls up to read earlier lines -> detaches auto-scroll and shows jump pill.
    scrollEl.scrollTop = 80;
    scrollEl.dispatchEvent(new Event("scroll", { bubbles: true }));
    await waitFor(() => container.querySelector("[data-mm-jump-live]") !== null);

    // New streaming line arrives while detached -> pill shows unseen segment count.
    emitAudio(
      makeAudioSnapshot({
        session_id: "sess-rec-01",
        mode: "record",
        phase: "recording",
        held_at: "2026-11-13T04:00:00Z",
        elapsed_seconds: 12,
        segments_total: 3,
        segments_done: 3,
        transcript:
          "Ada Lin: Confirm Harbour City launch date next Tuesday.\nMarcus Ho: Share venue floorplan.\nPriya Nair: Confirm AV vendor by Thursday.",
      }),
    );
    await waitFor(() =>
      (container.querySelector("[data-mm-jump-live]")?.textContent ?? "").includes("1 new"),
    );

    container.querySelector("[data-mm-jump-live]").click();
    await waitFor(() => container.querySelector("[data-mm-jump-live]") === null);
    expect(scrollEl.scrollTop).toBe(400);
  });

  test("host-prestarted audio-session-event switches to record mode and checkpoints draft", async () => {
    const { container, calls, emitAudio } = mountWithMockHost({
      records: [],
      route: {
        section: "new",
        view: "list",
        record_id: null,
        segment_id: null,
        params: { mode: "upload", title: "Host Started Sync", language: "zh" },
      },
      audioCapture: true,
    });
    await waitFor(() => container.querySelector('input[type="file"]') !== null);

    // Host pushes starting -> recording without clicking inside the iframe
    emitAudio(
      makeAudioSnapshot({
        session_id: "sess-host-handoff",
        mode: "record",
        phase: "recording",
        held_at: "2026-11-13T04:00:00Z",
        elapsed_seconds: 16,
        segments_total: 1,
        segments_done: 1,
        transcript: "Confirmed host handoff works immediately.",
      }),
    );

    await waitFor(() => container.querySelector(".mm-live-transcript-scroll") !== null);
    await waitFor(() => calls.some((c) => c.verb === "records.create"));
    const draftCall = calls.find((c) => c.verb === "records.create");
    expect(draftCall.args.profile.title).toBe("Host Started Sync");
    expect(draftCall.args.profile.status).toBe("draft");
    expect(draftCall.args.profile.transcript).toContain("Confirmed host handoff works immediately.");
  });
});

describe("Record-scoped minutes review", () => {
  const proposal = {
    summary: "Synthetic reviewed summary",
    decisions: [{ id: "dec-1", text: "Use the checklist", source_line: 1 }],
    followups: [
      { id: "fup-1", task: "Send welcome template", owner: null, due: null, status: "open", task_line: 1, owner_line: null, due_line: null, reviewer_confirmed: [] },
      { id: "fup-2", task: "Verify retry window", owner: null, due: null, status: "open", task_line: 1, owner_line: null, due_line: null, reviewer_confirmed: [] },
    ],
    removed_followup_ids: [],
  };
  const button = (container, text) => [...container.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
  const route = { section: "all", view: "list", record_id: "meeting-review", segment_id: null };

  const fakeChecks = () => {
    const originalSet = window.setTimeout;
    const originalClear = window.clearTimeout;
    const timers = new Map();
    let next = 1000000;
    let now = 0;
    window.setTimeout = (fn, delay, ...args) => {
      if (![2000, 4000, 8000, 16000, 30000].includes(delay)) return originalSet.call(window, fn, delay, ...args);
      const id = next++;
      timers.set(id, { fn, delay, due: now + delay });
      return id;
    };
    window.clearTimeout = (id) => {
      if (!timers.delete(id)) originalClear.call(window, id);
    };
    return {
      run(delay) {
        const entry = [...timers].find(([, timer]) => timer.delay === delay);
        expect(entry).toBeDefined();
        now = entry[1].due;
        timers.delete(entry[0]); entry[1].fn();
      },
      runNext() {
        const entry = [...timers].sort(([, a], [, b]) => a.due - b.due)[0];
        expect(entry).toBeDefined();
        now = entry[1].due;
        timers.delete(entry[0]); entry[1].fn();
        return now;
      },
      get scheduled() { return timers.size; },
      restore() { window.setTimeout = originalSet; window.clearTimeout = originalClear; },
    };
  };

  test("older review hosts retry only on an explicit same-key click", async () => {
    let attempts = 0;
    const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
      onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null } }
        : ++attempts === 1 ? uncertain : { ok: true, data: { revision: 1, draft: proposal } },
    });
    await waitFor(() => button(host.container, "Draft minutes"));
    button(host.container, "Draft minutes").click();
    await waitFor(() => host.container.textContent.includes("Not confirmed"));
    expect(host.calls.filter((c) => c.args.op === "draft").length).toBe(1);
    button(host.container, "Draft minutes").click();
    await waitFor(() => button(host.container, "Request approval"));
    const drafts = host.calls.filter((c) => c.args.op === "draft");
    expect(drafts[1].args).toEqual(drafts[0].args);
    expect(host.calls.some((c) => c.args.op === "draft_status")).toBe(false);
  });
  const uncertain = { ok: false, refusal: { code: "uncertain", text: "Not confirmed" } };

  test("immediate draft success does not check status", async () => {
    const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
      onReview: (args) => args.op === "info"
        ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } }
        : { ok: true, data: { revision: 1, draft: proposal } },
    });
    await waitFor(() => button(host.container, "Draft minutes"));
    button(host.container, "Draft minutes").click();
    await waitFor(() => button(host.container, "Request approval"));
    expect(host.calls.filter((c) => c.args.op === "draft").length).toBe(1);
    expect(host.calls.some((c) => c.args.op === "draft_status")).toBe(false);
  });

  test("uncertain draft recovers automatically with the same frozen request", async () => {
    const clock = fakeChecks();
    try {
      const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
        onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } }
          : args.op === "draft" ? uncertain : { ok: true, data: { revision: 1, draft: proposal } },
      });
      await waitFor(() => button(host.container, "Draft minutes"));
      button(host.container, "Draft minutes").click();
      await waitFor(() => host.container.textContent.includes("Checking draft status…"));
      expect(host.container.querySelector('[role="status"]').textContent).toContain("Checking draft status");
      clock.run(2000);
      await waitFor(() => button(host.container, "Request approval"));
      const draft = host.calls.find((c) => c.args.op === "draft").args;
      const status = host.calls.find((c) => c.args.op === "draft_status").args;
      expect(status).toEqual({ ...draft, op: "draft_status" });
      expect(host.calls.filter((c) => c.args.op === "draft").length).toBe(1);
    } finally { clock.restore(); }
  });

  test("automatically opens a receipt that is still pending after five checks", async () => {
    const clock = fakeChecks();
    let checks = 0;
    try {
      const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
        onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } }
          : args.op === "draft" ? uncertain
          : ++checks <= 5 ? { ok: true, data: { state: "pending", revision: 1 } }
          : { ok: true, data: { revision: 1, draft: proposal } },
      });
      await waitFor(() => button(host.container, "Draft minutes"));
      button(host.container, "Draft minutes").click();
      await waitFor(() => clock.scheduled);
      for (let i = 1; i <= 5; i++) {
        clock.runNext();
        await waitFor(() => checks === i && clock.scheduled);
      }
      expect(clock.runNext()).toBeGreaterThanOrEqual(54000);
      await waitFor(() => button(host.container, "Request approval"));
      const drafts = host.calls.filter((c) => c.args.op === "draft");
      const statuses = host.calls.filter((c) => c.args.op === "draft_status");
      expect(drafts.length).toBe(1);
      expect(statuses.map((c) => c.args)).toEqual(Array(6).fill({ ...drafts[0].args, op: "draft_status" }));
      expect(clock.scheduled).toBe(0);
    } finally { clock.restore(); }
  });

  test("manual checks coalesce with automatic recovery and never generate again", async () => {
    const clock = fakeChecks();
    let reply;
    try {
      const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
        onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } }
          : args.op === "draft" ? uncertain : new Promise((resolve) => { reply = resolve; }),
      });
      await waitFor(() => button(host.container, "Draft minutes"));
      button(host.container, "Draft minutes").click();
      await waitFor(() => button(host.container, "Check draft status"));
      button(host.container, "Check draft status").click();
      await waitFor(() => reply && button(host.container, "Check draft status").disabled);
      expect(clock.scheduled).toBe(0);
      button(host.container, "Check draft status").click();
      reply({ ok: true, data: { state: "pending", revision: 1 } });
      await waitFor(() => clock.scheduled === 1 && !button(host.container, "Check draft status").disabled);
      const calls = host.calls.filter((c) => c.args.op === "draft" || c.args.op === "draft_status");
      expect(calls.map((c) => c.args.op)).toEqual(["draft", "draft_status"]);
      expect(calls[1].args).toEqual({ ...calls[0].args, op: "draft_status" });
    } finally { clock.restore(); }
  });

  test("hidden meetings pause receipt checks and check immediately on return", async () => {
    const clock = fakeChecks();
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    let hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    const visibility = (value) => {
      hidden = value;
      document.dispatchEvent(new Event("visibilitychange"));
    };
    try {
      const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
        onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } }
          : args.op === "draft" ? uncertain : { ok: true, data: { revision: 1, draft: proposal } },
      });
      await waitFor(() => button(host.container, "Draft minutes"));
      button(host.container, "Draft minutes").click();
      await waitFor(() => clock.scheduled === 1);
      visibility(true);
      expect(clock.scheduled).toBe(0);
      expect(host.calls.some((c) => c.args.op === "draft_status")).toBe(false);
      visibility(false);
      await waitFor(() => button(host.container, "Request approval"));
      const draft = host.calls.find((c) => c.args.op === "draft").args;
      expect(host.calls.filter((c) => c.args.op === "draft_status").map((c) => c.args)).toEqual([{ ...draft, op: "draft_status" }]);
      expect(clock.scheduled).toBe(0);
    } finally {
      if (originalHidden) Object.defineProperty(document, "hidden", originalHidden);
      else delete document.hidden;
      clock.restore();
    }
  });

  test("terminal refusal stops without a status check", async () => {
    const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
      onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } }
        : { ok: false, refusal: { code: "forbidden", text: "Not permitted" } },
    });
    await waitFor(() => button(host.container, "Draft minutes"));
    button(host.container, "Draft minutes").click();
    await waitFor(() => host.container.textContent.includes("Not permitted"));
    expect(host.calls.some((c) => c.args.op === "draft_status")).toBe(false);
    expect(button(host.container, "Check draft status")).toBeUndefined();
  });

  test("revision conflict during a status check stops recovery", async () => {
    const clock = fakeChecks();
    try {
      const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
        onReview: (args, rows) => {
          if (args.op === "info") return { ok: true, data: { can_approve: false, pending: null, draft_status: true } };
          if (args.op === "draft") return uncertain;
          rows[0] = makeRecord("meeting-review", { revision: 2 });
          return { ok: false, refusal: { code: "revision_conflict", text: "Changed" } };
        },
      });
      await waitFor(() => button(host.container, "Draft minutes"));
      button(host.container, "Draft minutes").click();
      await waitFor(() => host.container.textContent.includes("Checking draft status…"));
      clock.run(2000);
      await waitFor(() => host.container.textContent.includes("The meeting changed."));
      expect(button(host.container, "Check draft status")).toBeUndefined();
      expect(host.calls.filter((c) => c.args.op === "draft_status").length).toBe(1);
    } finally { clock.restore(); }
  });

  test("unmount cancels scheduled status checks", async () => {
    const clock = fakeChecks();
    try {
      const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route, review: true,
        onReview: (args) => args.op === "info" ? { ok: true, data: { can_approve: false, pending: null, draft_status: true } } : uncertain,
      });
      await waitFor(() => button(host.container, "Draft minutes"));
      button(host.container, "Draft minutes").click();
      await waitFor(() => host.container.textContent.includes("Checking draft status…"));
      mountedRoot.unmount(); mountedRoot = null;
      expect(host.calls.some((c) => c.args.op === "draft_status")).toBe(false);
      expect(() => clock.run(2000)).toThrow();
    } finally { clock.restore(); }
  });

  test("old host never shows or calls review", async () => {
    const host = mountWithMockHost({ records: [makeRecord("meeting-review")], route });
    await waitFor(() => button(host.container, "Edit minutes"));
    expect(button(host.container, "Draft minutes")).toBeUndefined();
    expect(host.calls.some((c) => c.verb === "minutes.review")).toBe(false);
  });

  test("member edits and excludes locally, rebases only after conflict confirmation, and sees pending receipt", async () => {
    let submits = 0;
    let pendingDraft = null;
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review")], route, review: true,
      onReview: (args, rows) => {
        if (args.op === "info") return { ok: true, data: { can_approve: false, pending: pendingDraft ? { id: "proposal-1", revision: 2, draft: pendingDraft } : null } };
        if (args.op === "draft") return { ok: true, data: { revision: 1, draft: structuredClone(proposal) } };
        if (args.op === "submit" && ++submits === 1) {
          rows[0] = makeRecord("meeting-review", { revision: 2, profile: { transcript: "[02:10] A revised synthetic line." } });
          return { ok: false, refusal: { code: "conflict", text: "Revision changed" } };
        }
        pendingDraft = structuredClone(args.draft);
        return { ok: true, data: { state: "pending", proposal_id: "proposal-1" } };
      },
    });
    await waitFor(() => button(host.container, "Draft minutes"));
    button(host.container, "Draft minutes").click();
    await waitFor(() => button(host.container, "Request approval"));
    const owner = [...host.container.querySelectorAll(".mm-review-field label")].find((el) => el.textContent.startsWith("Owner")).querySelector("input");
    flushSync(() => setReactValue(owner, "Taylor"));
    const followup = [...host.container.querySelectorAll(".mm-review-item")].find((el) => [...el.querySelectorAll("input")].some((input) => input.value === "Verify retry window"));
    button(followup, "Exclude").click();
    await waitFor(() => host.container.textContent.includes("Explicitly removed follow-ups"));
    button(host.container, "Request approval").click();
    await waitFor(() => host.container.textContent.includes("Previous source"));
    expect(host.container.textContent).toContain("A revised synthetic line.");
    expect([...host.container.querySelectorAll("input")].some((input) => input.value === "Taylor")).toBe(true);
    const checkbox = host.container.querySelector('.mm-review-conflict input[type=\"checkbox\"]');
    checkbox.click();
    await waitFor(() => !button(host.container, "Use current revision").disabled);
    button(host.container, "Use current revision").click();
    await waitFor(() => !host.container.textContent.includes("Previous source"));
    button(host.container, "Request approval").click();
    await waitFor(() => host.container.textContent.includes("Pending owner approval"));
    const sent = host.calls.filter((c) => c.args.op === "submit").at(-1).args;
    expect(sent.expected_revision).toBe(2);
    expect(sent.draft.followups[0].owner).toBe("Taylor");
    expect(sent.draft.followups[0].reviewer_confirmed).toContain("owner");
    expect(sent.draft.removed_followup_ids).toEqual(["fup-2"]);
    expect(host.calls.some((c) => c.verb === "records.update")).toBe(false);
  });

  test("owner approves exact pending proposal only after applied receipt", async () => {
    const record = makeRecord("meeting-review");
    let finish;
    const host = mountWithMockHost({
      records: [record], route, review: true,
      onReview: (args) => args.op === "info"
        ? { ok: true, data: { can_approve: true, pending: { id: "proposal-1", revision: 1, draft: structuredClone(proposal) } } }
        : new Promise((resolve) => { finish = () => resolve({ ok: true, data: { state: "applied", record: makeRecord("meeting-review", { revision: 2, profile: { summary: proposal.summary } }) } }); }),
    });
    await waitFor(() => button(host.container, "Approve & save"));
    expect(host.container.textContent).toContain("Synthetic reviewed summary");
    button(host.container, "Approve & save").click();
    await waitFor(() => finish);
    expect(host.container.textContent).not.toContain("Minutes approved and saved.");
    finish();
    await waitFor(() => host.container.textContent.includes("Minutes approved and saved."));
    expect(host.calls.find((c) => c.args.op === "decision").args).toEqual({ op: "decision", record_id: "meeting-review", proposal_id: "proposal-1", decision: "approve" });
  });

  test("a stale pending proposal cannot be approved using the current transcript as historical evidence", async () => {
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review", { revision: 2, profile: { transcript: "New source only." } })], route, review: true,
      onReview: () => ({ ok: true, data: { can_approve: true, pending: { id: "proposal-1", revision: 1, draft: structuredClone(proposal) } } }),
    });
    await waitFor(() => button(host.container, "Approve & save"));
    expect(button(host.container, "Approve & save").disabled).toBe(true);
    expect(host.container.textContent).toContain("Current source");
    expect(host.container.textContent).toContain("New source only.");
    expect(host.container.querySelector(".mm-review-evidence")).toBeNull();
  });

  test("malformed authority response fails closed", async () => {
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review")], route, review: true,
      onReview: () => ({ ok: true, data: { can_approve: "true", pending: null } }),
    });
    await waitFor(() => host.container.textContent.includes("Invalid minutes review receipt"));
    expect(button(host.container, "Draft minutes")).toBeUndefined();
    expect(button(host.container, "Approve & save")).toBeUndefined();
  });

  test("bound specialist agent displays AI drafter attribution and allows drafting", async () => {
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review")], route, review: true,
      onReview: (args) => {
        if (args.op === "info") {
          return {
            ok: true,
            data: {
              can_approve: true,
              agent_required: true,
              agent: { id: "ap_scribe_1", name: "meeting-scribe", catalogue: "meeting-scribe" },
              pending: null,
            },
          };
        }
        return {
          ok: true,
          data: {
            revision: 1,
            agent: { id: "ap_scribe_1", name: "meeting-scribe", catalogue: "meeting-scribe" },
            draft: structuredClone(proposal),
          },
        };
      },
    });
    await waitFor(() => host.container.querySelector('[data-mm-review-agent="bound"]'));
    expect(host.container.querySelector('[data-mm-review-agent="bound"]').textContent).toContain("@meeting-scribe");
    expect(button(host.container, "Draft minutes").disabled).toBe(false);
    button(host.container, "Draft minutes").click();
    await waitFor(() => button(host.container, "Approve & save"));
    expect(host.container.textContent).toContain("Synthetic reviewed summary");
  });

  test("unbound specialist agent shows connect callout, disables drafting, and recovers on Check again", async () => {
    let infoCalls = 0;
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review")], route, review: true,
      onReview: () => {
        infoCalls += 1;
        return {
          ok: true,
          data: {
            can_approve: true,
            agent_required: true,
            agent: infoCalls === 1 ? null : { id: "ap_scribe_1", name: "meeting-scribe", catalogue: "meeting-scribe" },
            pending: null,
          },
        };
      },
    });
    await waitFor(() => host.container.querySelector('[data-mm-review-agent="required"]'));
    expect(host.container.textContent).toContain("Connect Meeting Note Scribe to draft minutes");
    expect(button(host.container, "Draft minutes").disabled).toBe(true);
    button(host.container, "Check again").click();
    await waitFor(() => host.container.querySelector('[data-mm-review-agent="bound"]'));
    expect(host.container.querySelector('[data-mm-review-agent="required"]')).toBeNull();
    expect(button(host.container, "Draft minutes").disabled).toBe(false);
  });

  test("409 meeting_minutes_agent_profile_required on draft switches cleanly to connect callout", async () => {
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review")], route, review: true,
      onReview: (args) => {
        if (args.op === "info") {
          return {
            ok: true,
            data: {
              can_approve: true,
              agent_required: true,
              agent: { id: "ap_scribe_1", name: "meeting-scribe", catalogue: "meeting-scribe" },
              pending: null,
            },
          };
        }
        return {
          ok: false,
          refusal: {
            code: "meeting_minutes_agent_profile_required",
            text: "Connect a Meeting Note Scribe (or workspace agent) to Meeting minutes before generating AI minutes.",
          },
        };
      },
    });
    await waitFor(() => button(host.container, "Draft minutes"));
    button(host.container, "Draft minutes").click();
    await waitFor(() => host.container.querySelector('[data-mm-review-agent="required"]'));
    expect(host.container.querySelector('[data-mm-review-agent="bound"]')).toBeNull();
    expect(button(host.container, "Draft minutes").disabled).toBe(true);
  });

  test("malformed agent attribution in review info fails closed", async () => {
    const host = mountWithMockHost({
      records: [makeRecord("meeting-review")], route, review: true,
      onReview: () => ({
        ok: true,
        data: { can_approve: true, agent_required: true, agent: { id: "", name: 123 }, pending: null },
      }),
    });
    await waitFor(() => host.container.textContent.includes("Invalid minutes review receipt"));
    expect(button(host.container, "Draft minutes")).toBeUndefined();
  });
});
