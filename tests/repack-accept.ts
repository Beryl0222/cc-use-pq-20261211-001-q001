import assert from "node:assert/strict";
import { issueRepack, repackAudit, verifyRepack } from "../src/custody/repack.js";
import { buildScenario, sourcesFor } from "./repack-scenario.js";

/**
 * Full narrative demonstration for pq-20261211-001-001:
 * one complete repack note + one half-arrived note are read at different
 * widths; the early unload is independently reconciled; only the repacked
 * in-transit piece is booked into the Friday window.
 */
const scenario = await buildScenario();
try {
  const atOne = await repackAudit(sourcesFor(scenario, 1), 60);
  const atWide = await repackAudit(sourcesFor(scenario, 8192), 60);
  assert.deepEqual(atWide, atOne, "width-independent audit");

  const envelope = await issueRepack(sourcesFor(scenario, 1), 60, scenario.repackEnvelopePath);
  const replay = await verifyRepack(sourcesFor(scenario, 65_536), scenario.repackEnvelopePath);
  assert.equal(replay.verified, true);
  assert.equal(replay.checksum, envelope.checksum);

  const book = atOne.books[0];
  const summary = {
    scenario: "Friday window crate change",
    widths: { narrow: 1, wide: 8192, identical: true },
    handoff: atOne.handoff.slice(0, 16) + "…",
    completeChanges: atOne.changes.map(change => ({
      book: change.book, objects: change.objects,
      original: [change.fromCrate, change.fromSeal],
      newBox: [change.toCrate, change.toSeal],
      witnesses: change.witnesses, evidence: [change.source, change.span.start, change.span.end],
    })),
    incompleteArrivals: atOne.faults.map(fault => ({ source: fault.span.source, reason: fault.reason, bytes: [fault.span.start, fault.span.end] })),
    reviewQueue: atOne.review.map(row => ({ id: row.id, reasons: row.reasons })),
    dispatch: book.objects.map(row => ({
      object: row.object, mass: row.mass, disposition: row.disposition,
      effectiveCrate: row.effectiveCrate ?? null, effectiveSeal: row.effectiveSeal ?? null,
      credentialReceipts: row.credentialReceipts ?? [],
    })),
    fridayWindow: book.placement,
    nextMass: book.nextMass,
    unloadedCredentials: atOne.credentials.verified.map(row => ({
      receipt: row.receipt, crate: row.crate, mass: row.mass, attributedObjects: row.attributedObjects,
    })),
    fridayUnloading: atOne.nextUnloading?.confirmed,
    consistency: atOne.consistency,
    repackReport: scenario.repackEnvelopePath,
  };
  console.log(JSON.stringify(summary, null, 2));

  assert.equal(atOne.consistency.consistent, true);
  assert.equal(atOne.changes.length, 1);
  assert.equal(atOne.faults.length, 1);
  assert.equal(book.objects.find(row => row.object === "Plate")?.disposition, "already_unloaded");
  assert.equal(book.objects.find(row => row.object === "Vase")?.disposition, "in_transit");
  console.log("ACCEPTANCE OK: 换箱已正式收件；半截说明留痕；复核队列独立；已卸凭据与周五窗口一致。");
} finally {
  await scenario.close();
}
