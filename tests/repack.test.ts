import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { canonical } from "../src/catalog/schema.js";
import { hash, encodeFrame } from "../src/wire/frame.js";
import { issueRepack, repackAudit, verifyRepack } from "../src/custody/repack.js";
import { HALF_CUT, buildScenario, repackNote, sourcesFor, type Scenario } from "./repack-scenario.js";

async function writeChangesInventory(s: Scenario, name: string, files: Array<{ source: string; file: string; bytes: Buffer }>) {
  const entries: Array<{ source: string; file: string }> = [];
  for (const [index, entry] of files.entries()) {
    const file = name + "-" + index + ".book";
    await writeFile(s.path(file), entry.bytes);
    entries.push({ source: entry.source, file });
  }
  const inventory = s.path(name + ".json");
  await writeFile(inventory, JSON.stringify({ streams: entries }));
  return inventory;
}

function cli(args: string[]) {
  return spawnSync(process.execPath, ["dist/src/cli.js", ...args], { encoding: "utf8" });
}

test("Friday repack case: width-independent intake, review queue and consistent window ledger", async t => {
  const s = await buildScenario();
  t.after(s.close);

  const narrow = await repackAudit(sourcesFor(s, 1), 60);
  const wide = await repackAudit(sourcesFor(s, 65_536), 60);
  assert.deepEqual(narrow, wide, "different read widths must reproduce the same audit");

  assert.equal(narrow.format, "loan-repack-audit/1");
  assert.equal(narrow.handoff, s.handoffChecksum);
  assert.equal(narrow.cutoff, 60);
  assert.deepEqual(narrow.sources.map(stamp => stamp.source).sort(),
    ["AtriumRepack", "NorthRepack", "ReviewRepack"]);
  const northBytes = await readFile(s.northChangesPath);
  const northStamp = narrow.sources.find(stamp => stamp.source === "NorthRepack")!;
  assert.equal(northStamp.size, northBytes.length);
  assert.equal(northStamp.digest, hash(northBytes));
  const halfBytes = await readFile(s.atriumHalfPath);
  assert.equal(halfBytes.length, HALF_CUT);

  const byId = new Map(narrow.instructions.map(row => [row.id, row]));
  const valid = byId.get("Repack-Vase-01")!;
  assert.equal(valid.status, "applied");
  assert.deepEqual(valid.reasons, []);
  assert.equal(valid.source, "NorthRepack");
  assert.equal(valid.span.end - valid.span.start, northBytes.length);
  assert.deepEqual(valid.originalConfirmation, { state: "confirmed", witness: ["OriginalBoxConfirm"] });

  const badSeal = byId.get("Repack-BadSeal")!;
  assert.equal(badSeal.status, "review");
  assert.ok(badSeal.reasons.includes("original_seal_mismatch"));
  const badObject = byId.get("Repack-BadObject")!;
  assert.equal(badObject.status, "review");
  assert.ok(badObject.reasons.includes("original_item_mismatch"));

  assert.equal(narrow.faults.length, 1);
  assert.deepEqual(narrow.faults[0], {
    span: { source: "AtriumRepack", start: 0, end: HALF_CUT }, reason: "wire:truncated",
  });
  assert.deepEqual(narrow.review.map(row => row.id).sort(), ["Repack-BadObject", "Repack-BadSeal"]);

  assert.equal(narrow.changes.length, 1);
  assert.deepEqual(narrow.changes[0], {
    book: "FridayLoan", objects: ["Vase"], fromCrate: "BoxN", fromSeal: "TieN",
    toCrate: "BoxF", toSeal: "TieF", minute: 44, instruction: "Repack-Vase-01",
    witnesses: ["Repack-Vase-01"], parties: ["North"],
    source: "NorthRepack", span: valid.span, digest: valid.digest,
  });

  const book = narrow.books.find(row => row.book === "FridayLoan")!;
  assert.equal(book.state, "review", "the mismatched complete notes stay attached as review ids");
  assert.deepEqual(book.reviewIds, ["Repack-BadObject", "Repack-BadSeal"]);
  assert.deepEqual(book.placement, { bay: "Main", from: 51, to: 63 });
  assert.equal(book.nextMass, 500, "only the repacked in-transit piece enters the Friday window");
  assert.deepEqual(book.problems, []);

  const plate = book.objects.find(row => row.object === "Plate")!;
  assert.equal(plate.disposition, "already_unloaded");
  assert.equal(plate.mass, 500);
  assert.deepEqual(plate.credentialReceipts, ["EarlyPlate"]);
  const vase = book.objects.find(row => row.object === "Vase")!;
  assert.equal(vase.disposition, "in_transit");
  assert.equal(vase.effectiveCrate, "BoxF");
  assert.equal(vase.effectiveSeal, "TieF");
  assert.equal(vase.changeId, "Repack-Vase-01");

  assert.deepEqual(book.newCrates.map(row => [row.crate, row.seal, row.mass, row.state, row.receipt]),
    [["BoxF", "TieF", 500, "unloaded", "FridayVase"]]);

  assert.deepEqual(narrow.credentials.verified.map(row => [row.receipt, row.status, row.attributedObjects]),
    [["EarlyPlate", "verified", ["Plate"]]]);
  assert.deepEqual(narrow.credentials.ignored, []);
  assert.deepEqual(narrow.nextUnloading?.confirmed, [{
    book: "FridayLoan", crate: "BoxF", receivingBay: "Main", state: "unloaded",
    receipt: "FridayVase", reportedMass: 500,
  }]);
  assert.deepEqual(narrow.nextUnloading?.ignored, []);

  assert.equal(narrow.consistency.consistent, true);
  assert.deepEqual(narrow.consistency.problems, []);
  assert.deepEqual(narrow.consistency.checks, {
    mass_partition_balanced: true,
    early_credentials_verified: true,
    only_evidenced_in_transit: true,
    window_available: true,
    next_unloading_matches: true,
  });

  const envelope = await issueRepack(sourcesFor(s, 1), 60, s.repackEnvelopePath);
  assert.equal(envelope.checksum, hash(canonical(narrow)));
  const verified = await verifyRepack(sourcesFor(s, 8192), s.repackEnvelopePath);
  assert.equal(verified.verified, true);
  assert.equal(verified.checksum, envelope.checksum);
  await assert.rejects(() => issueRepack(sourcesFor(s, 1), 60, s.repackEnvelopePath), /EEXIST/);

  const cliNarrow = cli(["repack", "--report", s.handoffPath, "--changes", s.changesInventoryPath,
    "--catalog", s.catalogPath, "--inventory", s.inventoryPath, "--receipts", s.receiptsPath,
    "--credentials", s.earlyPath, "--next-receipts", s.fridayPath, "--at", "60", "--width", "1"]);
  assert.equal(cliNarrow.status, 0, cliNarrow.stderr);
  const cliWide = cli(["repack", "--report", s.handoffPath, "--changes", s.changesInventoryPath,
    "--catalog", s.catalogPath, "--inventory", s.inventoryPath, "--receipts", s.receiptsPath,
    "--credentials", s.earlyPath, "--next-receipts", s.fridayPath, "--at", "60", "--width", "8192"]);
  assert.equal(cliWide.status, 0, cliWide.stderr);
  assert.deepEqual(JSON.parse(cliWide.stdout), JSON.parse(cliNarrow.stdout));

  const cliIssue = cli(["issue-repack", "--report", s.handoffPath, "--changes", s.changesInventoryPath,
    "--catalog", s.catalogPath, "--inventory", s.inventoryPath, "--receipts", s.receiptsPath,
    "--credentials", s.earlyPath, "--next-receipts", s.fridayPath, "--at", "60",
    "--out", s.path("cli-repack.json"), "--width", "1"]);
  assert.equal(cliIssue.status, 0, cliIssue.stderr);
  const cliVerify = cli(["verify-repack", "--report", s.handoffPath, "--changes", s.changesInventoryPath,
    "--catalog", s.catalogPath, "--inventory", s.inventoryPath, "--receipts", s.receiptsPath,
    "--credentials", s.earlyPath, "--next-receipts", s.fridayPath, "--out", s.path("cli-repack.json"),
    "--width", "65536"]);
  assert.equal(cliVerify.status, 0, cliVerify.stderr);
  assert.deepEqual(JSON.parse(cliVerify.stdout), { verified: true, checksum: envelope.checksum });
});

test("exact original seal and original item are required for a complete note", async t => {
  const s = await buildScenario();
  t.after(s.close);
  const base = { report: s.handoffPath, catalog: s.catalogPath, inventory: s.inventoryPath,
    receipts: s.receiptsPath, width: 4 };

  const wrongSeal = encodeFrame(repackNote({ id: "WrongSeal", seal: "TieX", newCrate: "BoxX", newSeal: "TieXs" }));
  const wrongItem = encodeFrame(repackNote({ id: "WrongItem", objects: ["Ghost"], newCrate: "BoxY", newSeal: "TieYs" }));
  const wrongProof = encodeFrame(repackNote({ id: "WrongProof", proof: "a".repeat(64), newCrate: "BoxZ", newSeal: "TieZs" }));
  const inventory = await writeChangesInventory(s, "mismatch", [
    { source: "WrongSealChannel", file: "wrong-seal.book", bytes: wrongSeal },
    { source: "WrongItemChannel", file: "wrong-item.book", bytes: wrongItem },
    { source: "WrongProofChannel", file: "wrong-proof.book", bytes: wrongProof },
  ]);
  const audit = await repackAudit({ ...base, changes: inventory }, 60);
  assert.equal(audit.changes.length, 0);
  const statuses = new Map(audit.instructions.map(row => [row.id, row]));
  assert.ok(statuses.get("WrongSeal")!.reasons.includes("original_seal_mismatch"));
  assert.ok(statuses.get("WrongItem")!.reasons.includes("original_item_mismatch"));
  assert.ok(statuses.get("WrongProof")!.reasons.includes("proof_mismatch"));
  assert.equal(audit.review.length, 3);
  const book = audit.books[0];
  assert.equal(book.state, "review");
  assert.deepEqual(book.problems, []);
  assert.equal(book.objects.find(row => row.object === "Vase")!.disposition, "held_original");
});

test("matching notes from both parties corroborate one change; conflicting destinations do not apply", async t => {
  const s = await buildScenario();
  t.after(s.close);
  const base = { report: s.handoffPath, catalog: s.catalogPath, inventory: s.inventoryPath, width: 16 };

  const lenderNote = encodeFrame(repackNote({ id: "Change-Lender", party: "North", minute: 44 }));
  const receiverNote = encodeFrame(repackNote({ id: "Change-Receiver", party: "Atrium", minute: 45 }));
  const corroboratedInventory = await writeChangesInventory(s, "corroborated", [
    { source: "NorthBatch", file: "lender.book", bytes: lenderNote },
    { source: "AtriumBatch", file: "receiver.book", bytes: receiverNote },
  ]);
  const corroborated = await repackAudit({ ...base, changes: corroboratedInventory }, 60);
  assert.equal(corroborated.changes.length, 1);
  assert.deepEqual(corroborated.changes[0].witnesses, ["Change-Lender", "Change-Receiver"]);
  assert.deepEqual(corroborated.changes[0].parties, ["Atrium", "North"]);
  assert.equal(corroborated.instructions.every(row => row.status === "applied"), true);

  const destinationA = encodeFrame(repackNote({ id: "Dest-A", newCrate: "BoxA", newSeal: "TieA" }));
  const destinationB = encodeFrame(repackNote({ id: "Dest-B", newCrate: "BoxB", newSeal: "TieB", minute: 45 }));
  const conflictInventory = await writeChangesInventory(s, "conflict", [
    { source: "DestAChannel", file: "a.book", bytes: destinationA },
    { source: "DestBChannel", file: "b.book", bytes: destinationB },
  ]);
  const conflicted = await repackAudit({ ...base, changes: conflictInventory }, 60);
  assert.equal(conflicted.changes.length, 0);
  assert.deepEqual(conflicted.review.map(row => row.id).sort(), ["Dest-A", "Dest-B"]);
  assert.ok(conflicted.instructions.every(row => row.reasons.includes("conflicting_repack_destination")));
});

test("a half-arrived note is a stable fault while the complete note still applies", async t => {
  const s = await buildScenario();
  t.after(s.close);
  const complete = encodeFrame(repackNote({ id: "OnlyComplete" }));
  const half = encodeFrame(repackNote({ id: "OnlyHalf", objects: ["Plate"], newCrate: "BoxH", newSeal: "TieH" }))
    .subarray(0, 40);
  const inventory = await writeChangesInventory(s, "half-only", [
    { source: "CompleteChannel", file: "complete.book", bytes: complete },
    { source: "HalfChannel", file: "half.book", bytes: half },
  ]);
  const audit = await repackAudit({
    report: s.handoffPath, changes: inventory, catalog: s.catalogPath, inventory: s.inventoryPath, width: 1,
  }, 60);
  assert.equal(audit.instructions.length, 1);
  assert.equal(audit.instructions[0].id, "OnlyComplete");
  assert.equal(audit.instructions[0].status, "applied");
  assert.equal(audit.faults.length, 1);
  assert.equal(audit.faults[0].reason, "wire:truncated");
  assert.equal(audit.faults[0].span.end, 40);
  assert.equal(audit.changes.length, 1);
});

test("early credential mass that does not partition the original crate fails consistency", async t => {
  const s = await buildScenario();
  t.after(s.close);
  await writeFile(s.path("early-bad.json"), JSON.stringify({
    format: "loan-unloading/1", handoff: s.handoffChecksum,
    receipts: [{ receipt: "EarlyPlateBad", book: "FridayLoan", crate: "BoxN", bay: "Main",
      receiver: "Atrium", proof: s.proof, minute: 40, mass: 499, result: "unloaded" }],
  }));
  const audit = await repackAudit(
    { ...sourcesFor(s, 8192), credentials: s.path("early-bad.json") }, 60);
  const book = audit.books[0];
  assert.ok(book.problems.includes("early_credential_mass_mismatch"));
  assert.equal(book.state, "conflict");
  assert.equal(book.objects.find(row => row.object === "Plate")!.disposition, "unverified_early");
  assert.equal(audit.consistency.consistent, false);
  assert.ok(audit.consistency.problems.includes("early_credential_mass_mismatch"));
  assert.deepEqual(audit.credentials.ignored.map(row => [row.receipt, row.reason]),
    [["EarlyPlateBad", "mass_attribution_mismatch"]]);
});

test("repack audit rejects a collection bound to another handoff", async t => {
  const s = await buildScenario();
  t.after(s.close);
  await writeFile(s.path("foreign.json"), JSON.stringify({
    format: "loan-unloading/1", handoff: "b".repeat(64), receipts: [],
  }));
  await assert.rejects(
    () => repackAudit({ ...sourcesFor(s, 8192), credentials: s.path("foreign.json") }, 60),
    /another handoff/,
  );
});

test("next-window receipts accept only the evidenced new crate with matching mass", async t => {
  const s = await buildScenario();
  t.after(s.close);
  await writeFile(s.path("friday-extra.json"), JSON.stringify({
    format: "loan-unloading/1", handoff: s.handoffChecksum,
    receipts: [
      { receipt: "FridayVase", book: "FridayLoan", crate: "BoxF", bay: "Main", receiver: "Atrium",
        proof: s.proof, minute: 55, mass: 500, result: "unloaded" },
      { receipt: "OldCrateFriday", book: "FridayLoan", crate: "BoxN", bay: "Main", receiver: "Atrium",
        proof: s.proof, minute: 56, mass: 1000, result: "unloaded" },
      { receipt: "BadNewMass", book: "FridayLoan", crate: "BoxF", bay: "Main", receiver: "Atrium",
        proof: s.proof, minute: 57, mass: 499, result: "unloaded" },
    ],
  }));
  const audit = await repackAudit({ ...sourcesFor(s, 16), nextReceipts: s.path("friday-extra.json") }, 60);
  assert.deepEqual(audit.nextUnloading!.confirmed.map(row => [row.crate, row.state, row.receipt]),
    [["BoxF", "unloaded", "FridayVase"]]);
  assert.deepEqual(audit.nextUnloading!.ignored.map(row => [row.receipt, row.reason]).sort(), [
    ["BadNewMass", "mass_mismatch"],
    ["OldCrateFriday", "repacked_original_crate"],
  ]);
  assert.equal(audit.consistency.checks.next_unloading_matches, true);
  assert.equal(audit.consistency.consistent, true);
});
