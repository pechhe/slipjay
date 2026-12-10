import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { parseExecutionPolicy } from "../../src/lib/policy/execution-policy.ts";
import { commitIssue, withIssueTrailer } from "../../src/lib/build/issue-references.ts";
import { buildRoute } from "../../src/lib/build/build-admission.ts";
import { buildLandingHandoff, buildSessionFrom } from "../../src/lib/build/build-handoff.ts";
import { BuildRefusal, buildItemClosed, buildItemClosedForEvidence, evidenceItemState, trackerOf, workItemClosed, workItemTitle } from "../../src/lib/build/tracker.ts";
import type { BuildItem, BuildReader } from "../../src/lib/build/tracker.ts";
import { item, SESSION } from "./fixtures/build-tracker-fixture.ts";

/** A Build reader answering from `items`, by number or id, and listing a parent's Tickets. */
function build(items: BuildItem[]): { read: BuildReader; calls: string[] } {
  const calls: string[] = [];
  const read: BuildReader = async (action, input) => {
    calls.push(`${action} ${JSON.stringify(input)}`);
    if (action === "list") return items.filter((entry) => entry.parentId === input.parentId && entry.kind === input.kind);
    const found = items.find((entry) => entry.number === input.number || entry.id === input.itemId);
    if (!found) throw new BuildRefusal("read", "build_item_unavailable");
    return found;
  };
  return { read, calls };
}

test("slipjay.json chooses the tracker: GitHub unless it declares Forge, and nothing else", () => {
  const policy = (extra: Record<string, unknown>) => JSON.stringify({ version: 1, requiredLandingVerification: [], ...extra });
  assert.equal(trackerOf(parseExecutionPolicy(policy({}))), "github");
  assert.equal(trackerOf(parseExecutionPolicy(policy({ tracker: "github" }))), "github");
  assert.equal(trackerOf(parseExecutionPolicy(policy({ tracker: "forge" }))), "forge");
  // A repository that has not switched yet keeps working; #4667 removes the old value.
  assert.equal(trackerOf(parseExecutionPolicy(policy({ tracker: "build" }))), "build");
  assert.throws(() => parseExecutionPolicy(policy({ tracker: "linear" })), /tracker other than "github", "build" or "forge"/);
});

test("a Forge-tracked landing names its item in a Forge trailer, which promotion reads back", () => {
  assert.equal(withIssueTrailer("Do it", 41, "o/r", "forge"), "Do it\n\nForge: #41");
  // A repository still declaring `build` writes the old trailer, which readers keep accepting.
  assert.equal(withIssueTrailer("Do it", 41, "o/r", "build"), "Do it\n\nBuild: #41");
  assert.equal(withIssueTrailer("Do it", 41, "o/r"), "Do it\n\nIssue: o/r#41");
  // `#N` in a description may be a GitHub reference, so it never stands in for the Build trailer.
  assert.equal(withIssueTrailer("Implement #41", 41, "o/r", "build"), "Implement #41\n\nBuild: #41");
  assert.equal(withIssueTrailer("Fix o/r#41", 41, "o/r", "build"), "Fix o/r#41\n\nBuild: #41");
  assert.equal(withIssueTrailer("Do it\n\nBuild: #41", 41, "o/r", "build"), "Do it\n\nBuild: #41");
  // A full description keeps its body and trailers verbatim; Build joins the trailer block, or is not added twice.
  const body = "Do it\n\nFirst.\n\nSecond.\n\nCo-Authored-By: A <a@b.c>";
  assert.equal(withIssueTrailer(body, 41, "o/r", "build"), `${body}\nBuild: #41`);
  assert.equal(withIssueTrailer(`${body}\nBuild: #41`, 41, "o/r", "build"), `${body}\nBuild: #41`);
  assert.equal(commitIssue("Do it\n\nBuild: #41", "o/r", "build"), 41);
  // Only the Build trailer names a Build item: GitHub references from before the switch name none.
  for (const description of ["Fix workspace (#48)", "Fixes #48", "Do it\n\nIssue: o/r#48"]) assert.equal(commitIssue(description, "o/r", "build"), null, description);
});

test("a Build item is closed once nothing is left to deliver, and a legacy item always is", async () => {
  for (const status of ["landed", "accepted", "dropped", "achieved", "superseded", "imported_closed"]) assert.equal(buildItemClosed({ kind: "ticket", status }), true, status);
  for (const status of ["inbox", "shaping", "ready", "in_progress", "open", "proposed"]) assert.equal(buildItemClosed({ kind: "spec", status }), false, status);
  assert.equal(buildItemClosed({ kind: "legacy", status: "ready" }), true);

  const { read } = build([item({ number: 5, status: "dropped" }), item({ number: 6, title: "  Ship it  " }), item({ number: 7, kind: "legacy", status: "imported" })]);
  assert.equal(await workItemClosed("/unused", "build", 5, read), true);
  assert.equal(await workItemClosed("/unused", "build", 6, read), false);
  assert.equal(await workItemClosed("/unused", "build", 7, read), true);
  assert.equal(await workItemTitle("/unused", "build", 6, read), "Ship it");
  // Unknown, never guessed: a missing item, or no way to read Build, keeps the workspace and the description as they are.
  assert.equal(await workItemClosed("/unused", "build", 8, read), null);
  assert.equal(await workItemClosed("/unused", "build", 6), null);
  assert.equal(await workItemTitle("/unused", "build", 6), null);
});

test("for run evidence a landed item is still open, while prune --empty's reading keeps calling it closed", async () => {
  for (const status of ["accepted", "dropped", "achieved", "superseded", "imported_closed"]) assert.equal(buildItemClosedForEvidence({ kind: "spec", status }), true, status);
  for (const status of ["landed", "inbox", "shaping", "ready", "in_progress"]) assert.equal(buildItemClosedForEvidence({ kind: "spec", status }), false, status);
  assert.equal(buildItemClosedForEvidence({ kind: "legacy", status: "ready" }), true);

  const change = (occurredAt: string, to: string, extra: Record<string, unknown> = {}) => ({ kind: "status_changed", occurredAt, detail: JSON.stringify({ from: "ready", to }), ...extra });
  const { read } = build([
    item({ number: 5, status: "landed" }),
    { ...item({ number: 6, status: "accepted" }), closedAt: null, timeline: [change("2026-12-01T10:00:00Z", "landed"), change("2026-12-03T10:00:00Z", "accepted"), { kind: "edited", occurredAt: "2026-12-09T10:00:00Z", detail: "{}" }] } as BuildItem,
    { ...item({ number: 7, status: "imported_closed" }), closedAt: "2026-10-13T17:46:55.000Z", timeline: [] } as BuildItem,
    // Reopened and closed again: the close that stands is the last one, and a reversed change is not one.
    { ...item({ number: 8, status: "dropped" }), timeline: [change("2026-11-01T00:00:00Z", "accepted"), change("2026-11-05T00:00:00Z", "ready"), change("2026-11-20T00:00:00Z", "dropped"), change("2026-11-25T00:00:00Z", "accepted", { reversedAt: "2026-11-25T01:00:00Z" })] } as BuildItem,
    item({ number: 9, status: "accepted" }),
  ]);
  // The same landed item: closed for `prune --empty`, open for the evidence its acceptance may still need.
  assert.equal(await workItemClosed("/unused", "forge", 5, read), true);
  assert.deepEqual(await evidenceItemState(read, 5), { closed: false, closedAt: null });
  assert.deepEqual(await evidenceItemState(read, 6), { closed: true, closedAt: Date.parse("2026-12-03T10:00:00Z") });
  assert.deepEqual(await evidenceItemState(read, 7), { closed: true, closedAt: Date.parse("2026-10-13T17:46:55.000Z") });
  assert.deepEqual(await evidenceItemState(read, 8), { closed: true, closedAt: Date.parse("2026-11-20T00:00:00Z") });
  // Closed, but Build names no date: the caller keeps what it cannot date.
  assert.deepEqual(await evidenceItemState(read, 9), { closed: true, closedAt: null });
  // Unknown, never guessed: a missing item, a reader that throws, or no reader at all.
  assert.equal(await evidenceItemState(read, 99), null);
  assert.equal(await evidenceItemState(async () => { throw new Error("runner down"); }, 5), null);
  assert.equal(await evidenceItemState(undefined, 5), null);
});

test("Build's 503 for an unknown item is its refusal; any other 503 is no answer", async () => {
  const answering = (status: number, body: unknown) => buildRoute({ origin: "https://hq.example.com", token: "t",
    fetch: async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }) });
  assert.deepEqual(await answering(503, { status: "unavailable", code: "build_item_unavailable" })("read", { number: 1 }), { kind: "refused", code: "build_item_unavailable" });
  assert.equal((await answering(503, { status: "unavailable", code: "hq_build_store_unavailable" })("read", { number: 1 })).kind, "unavailable");
  assert.equal((await answering(503, "<html>Service Unavailable</html>")("read", { number: 1 })).kind, "unavailable");
});

test("a Build-tracked landing refuses before submitting when Build cannot confirm whose delivery it is", async () => {
  const spec = item({ number: 10, kind: "spec", status: "in_progress" });
  const other = item({ number: 20, kind: "spec", status: "in_progress" });
  const landed = item({ number: 50, kind: "spec", status: "landed" });
  const accepted = item({ number: 60, kind: "spec", status: "accepted" });
  const { read } = build([spec, other, item({ number: 11, parentId: spec.id }), item({ number: 12, parentId: spec.id }), item({ number: 21, parentId: other.id }),
    item({ number: 30, kind: "decision", status: "proposed" }), item({ number: 40, kind: "spec", status: "inbox" }), landed, accepted,
    item({ number: 51, parentId: landed.id, status: "landed" }), item({ number: 61, parentId: accepted.id, status: "landed" })]);
  const binds: Record<string, { generation: number; endedAt: string | null }[]> = { [spec.id]: [{ generation: 1, endedAt: null }] };
  const reader: BuildReader = (action, input) => action === "binds" ? Promise.resolve(binds[input.specId as string] ?? []) : read(action, input);
  const request = (fields: Partial<Parameters<typeof buildLandingHandoff>[0]>) =>
    buildLandingHandoff({ source: "a".repeat(40), description: "Do it\n\nBody", issueNumber: 11, tickets: [], sessionId: SESSION, read: reader, ...fields });

  assert.deepEqual((await request({})).build, { specId: spec.id, ticketIds: [item({ number: 11 }).id], bodyRevision: null, bindGeneration: 1, sessionId: SESSION });
  assert.deepEqual((await request({ issueNumber: 10 })).build, { specId: spec.id, ticketIds: [], bodyRevision: null, bindGeneration: 1, sessionId: SESSION }, "a Spec lands with no Tickets");
  assert.deepEqual((await request({ tickets: [12, 11] })).build, { specId: spec.id, ticketIds: [item({ number: 11 }).id, item({ number: 12 }).id], bodyRevision: null, bindGeneration: 1, sessionId: SESSION });
  assert.deepEqual((await request({ issueNumber: null, sessionId: undefined })).build, { unassociated: true });
  assert.equal((await request({})).intent, "Do it");

  await assert.rejects(request({ sessionId: undefined }), /weave_forge_session \(action "start_session"\).*--session <id>.*WEAVE_FORGE_SESSION_ID/);
  await assert.rejects(request({ sessionId: "not-a-session" }), /not a session id/);
  await assert.rejects(request({ issueNumber: 21 }), /Spec #20 has no current lead: bind it with weave_forge_session \(action "bind"\)/);
  await assert.rejects(request({ issueNumber: 40 }), /Spec #40 shaped and bound, but it is in inbox: set it to ready with weave_forge_item \(action "set_status"/, "an unshaped Spec names shaping first, with or without a session");
  await assert.rejects(request({ issueNumber: 40, sessionId: undefined }), /it is in inbox/);
  await assert.rejects(request({ tickets: [21] }), /#21 is not a Ticket of Spec #10/);
  await assert.rejects(request({ issueNumber: 30 }), /is a decision, not a Spec or a Spec's Ticket/);
  await assert.rejects(request({ issueNumber: 99 }), /Build has no item #99/);
  await assert.rejects(request({ issueNumber: null, tickets: [11] }), /--ticket needs a workspace with a Build item/);
  await assert.rejects(request({ issueNumber: null }), /Build session needs a workspace with a Build item: attach the Spec with attach-issue/, "a session with no Build item is refused, not landed as a chore");
  assert.deepEqual((await request({ issueNumber: null, sessionId: "  " })).build, { unassociated: true }, "a blank session is no session");
  assert.deepEqual((await request({ issueNumber: null, sessionId: "  ", forgeProject: "owner/project" })).build, { unassociated: true, project: "owner/project" }, "a chore carries its workspace's Forge project");
  assert.deepEqual((await request({ issueNumber: 50, forgeProject: "owner/project" })).build, { unassociated: true, project: "owner/project" }, "so does a chore from a Landed Spec's workspace");
  // A Spec Build takes no delivery of still takes the fix, from the workspace it was found in, as a chore its lead attaches.
  assert.deepEqual((await request({ issueNumber: 50 })).build, { unassociated: true }, "a Landed Spec's own workspace lands as a chore");
  assert.deepEqual((await request({ issueNumber: 50, sessionId: undefined })).build, { unassociated: true });
  assert.deepEqual((await request({ issueNumber: 51 })).build, { unassociated: true }, "a Ticket whose Spec has landed lands as a chore too");
  assert.deepEqual((await request({ issueNumber: 60 })).build, { unassociated: true });
  // A named --ticket cannot be honored as a chore: the error names the routes that work, not a session Build would refuse.
  await assert.rejects(request({ issueNumber: 50, tickets: [51] }), /cannot be a delivery of Spec #50, which is landed.*bind_status_invalid.*weave_forge_finding \(action "dispose_finding", decision fix\).*In progress.*--session <id> --ticket <n>.*weave_forge_session \(action "associate_landing"\)/);
  await assert.rejects(request({ issueNumber: 50, tickets: [51] }), /drop --ticket/, "the chore route says to drop --ticket");
  await assert.rejects(request({ issueNumber: 60, tickets: [61] }), /Spec #60, which is accepted, and Build would refuse the bind \(bind_status_invalid\): an Accepted Spec can be reopened.*weave_forge_outcome \(action "reopen"\).*new work, so land it as a chore \(drop --ticket\) and attach it with weave_forge_session \(action "associate_landing"\)/,
    "accepted work names reopen and the chore route");
  await assert.doesNotReject(request({ issueNumber: 50, sessionId: "not-a-session" }), "a closed Spec never needs the session's shape: nothing is bound");

  // The notice printed for a chore fallback names the route for that status only.
  const notices = async (issueNumber: number) => {
    const told: string[] = [];
    await request({ issueNumber, onNoDelivery: (message) => told.push(message) });
    return told;
  };
  assert.match((await notices(50)).join(), /Spec #50 is landed.*weave_forge_finding \(action "dispose_finding", decision fix\)/, "a Landed Spec may be reopened by a fix disposition");
  const [acceptedNotice] = await notices(60);
  assert.match(acceptedNotice!, /Spec #60 is accepted.*Accepted Spec can be reopened.*weave_forge_outcome/);
  assert.doesNotMatch(acceptedNotice!, /dispose_finding/, "an Accepted Spec is never pointed at a reopen");
  assert.deepEqual(await notices(10), [], "a Spec Build takes a delivery of says nothing");
  const dropped = item({ number: 70, kind: "spec", status: "dropped" });
  const later = build([dropped]).read;
  const told: string[] = [];
  await buildLandingHandoff({ source: "a".repeat(40), description: "x", issueNumber: 70, tickets: [], sessionId: undefined, read: later, onNoDelivery: (message) => told.push(message) });
  assert.match(told.join(), /Spec #70 is dropped.*land it as a chore.*weave_forge_session \(action "associate_landing"\)/);
  assert.doesNotMatch(told.join(), /dispose_finding/);
});

test("the lead session comes from WEAVE_FORGE_SESSION_ID, else either name it had before the Weave rename", () => {
  assert.equal(buildSessionFrom({ WEAVE_FORGE_SESSION_ID: " new ", HQ_FORGE_SESSION_ID: "mid", HQ_BUILD_SESSION_ID: "old" }), "new");
  assert.equal(buildSessionFrom({ WEAVE_FORGE_SESSION_ID: "", HQ_FORGE_SESSION_ID: "mid", HQ_BUILD_SESSION_ID: "old" }), "mid");
  assert.equal(buildSessionFrom({ HQ_BUILD_SESSION_ID: "old" }), "old");
  assert.equal(buildSessionFrom({}), undefined);
});
