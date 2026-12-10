import { archived, writeOnce } from "../dispatch/archive.js";
import { catalog } from "../catalog/loans.js";
import { canonical, contains, fields, natural, order, sha } from "../catalog/schema.js";
import { ReceiptIndex, receipts as parseReceipts } from "./receipts.js";
import { reduceReceipts } from "./unloading.js";
import { collectBooks, readJson, type FileStamp } from "../wire/intake-files.js";
import { collectRepackStreams, type FiledRepack } from "../wire/repack.js";
import { hash, type Span } from "../wire/frame.js";
import type { IntakeFault, Book, FiledPiece } from "../wire/book.js";
import type { Handoff } from "./inspection.js";

export interface RepackSources {
  report: string;
  changes: string;
  width?: number;
  catalog?: string;
  inventory?: string;
  receipts?: string;
  credentials?: string;
  nextReceipts?: string;
}

export type RepackStatus = "applied" | "review" | "pending";

export interface RepackInstructionFinding {
  id: string;
  source: string;
  span: Span;
  digest: string;
  minute: number;
  book: string;
  lender: string;
  objects: string[];
  crate: string;
  seal: string;
  newCrate: string;
  newSeal: string;
  proof?: string;
  party?: string;
  visible: boolean;
  status: RepackStatus;
  reasons: string[];
  copies: number;
  changeKey: string;
  originalConfirmation?: { state: string; witness: string[] };
}

export interface AppliedChange {
  book: string;
  objects: string[];
  fromCrate: string;
  fromSeal: string;
  toCrate: string;
  toSeal: string;
  minute: number;
  instruction: string;
  witnesses: string[];
  parties: string[];
  source: string;
  span: Span;
  digest: string;
}

export type ObjectDispatch = "in_transit" | "already_unloaded" | "held_original" | "unverified_early";

export interface RepackObjectRow {
  object: string;
  mass: number;
  originalCrate: string;
  originalSeal?: string;
  disposition: ObjectDispatch;
  effectiveCrate?: string;
  effectiveSeal?: string;
  changeId?: string;
  credentialReceipts?: string[];
  reasons: string[];
}

export interface NewCrateWindowRow {
  crate: string;
  seal: string;
  mass: number;
  objects: string[];
  changeIds: string[];
  state: "unloaded" | "deferred" | "missing" | "conflict";
  receipt?: string;
  reportedMass?: number;
}

export interface CredentialVerification {
  receipt: string;
  book: string;
  crate: string;
  bay: string;
  minute: number;
  mass: number;
  result: string;
  attributedObjects: string[];
  status: "verified" | "ignored";
  reason?: string;
}

export interface RepackBookRow {
  book: string;
  lender: string;
  receiver: string;
  proof: string;
  state: "consistent" | "review" | "conflict";
  placement?: { bay: string; from: number; to: number };
  nextMass: number;
  objects: RepackObjectRow[];
  newCrates: NewCrateWindowRow[];
  problems: string[];
  reviewIds: string[];
}

export interface NextUnloadingConfirmed {
  book: string;
  crate: string;
  receivingBay: string;
  state: string;
  receipt?: string;
  reportedMass?: number;
}

export interface RepackAudit {
  format: "loan-repack-audit/1";
  handoff: string;
  cutoff: number;
  inputs: Record<string, string | null>;
  sources: FileStamp[];
  instructions: RepackInstructionFinding[];
  faults: IntakeFault[];
  review: RepackInstructionFinding[];
  changes: AppliedChange[];
  books: RepackBookRow[];
  credentials: { verified: CredentialVerification[]; ignored: CredentialVerification[] };
  nextUnloading: { confirmed: NextUnloadingConfirmed[]; ignored: Array<{ receipt: string; reason: string }> } | null;
  consistency: { consistent: boolean; checks: Record<string, boolean>; problems: string[] };
}

const contentOf = (x: FiledRepack) => ({
  type: x.type, id: x.id, book: x.book, lender: x.lender, minute: x.minute,
  objects: x.objects, crate: x.crate, seal: x.seal, newCrate: x.newCrate, newSeal: x.newSeal,
  proof: x.proof ?? null, party: x.party ?? null, note: x.note ?? null,
});

const changeKeyOf = (x: Pick<RepackInstructionFinding, "book" | "objects" | "crate" | "seal" | "newCrate" | "newSeal">) =>
  [x.book, [...x.objects].sort(order).join(","), x.crate, x.seal, x.newCrate, x.newSeal].join("|");

function credentialRow(
  row: { receipt: string; book: string; crate: string; bay: string; minute: number; mass: number; result: string },
  status: "verified" | "ignored", attributedObjects: string[], reason?: string,
): CredentialVerification {
  return { receipt: row.receipt, book: row.book, crate: row.crate, bay: row.bay, minute: row.minute,
    mass: row.mass, result: row.result, attributedObjects, status, ...(reason ? { reason } : {}) };
}

export async function repackAudit(sources: RepackSources, cutoff: number): Promise<RepackAudit> {
  natural(cutoff, "repack cutoff");
  const width = sources.width ?? 8192;
  const archive = await archived(sources.report);
  const report = archive.report;
  const handoff = archive.checksum;
  if (cutoff < report.cutoff) {
    throw new Error("repack cutoff precedes the original handoff decision");
  }

  const [collection, changesInventoryRaw, catalogRaw, receiptsRaw, bookSource, credentialsRaw, nextRaw] =
    await Promise.all([
      collectRepackStreams(sources.changes, width),
      readJson(sources.changes),
      sources.catalog ? readJson(sources.catalog) : Promise.resolve(undefined),
      sources.receipts ? readJson(sources.receipts) : Promise.resolve(undefined),
      sources.inventory ? collectBooks(sources.inventory, width) : Promise.resolve(undefined),
      sources.credentials ? readJson(sources.credentials) : Promise.resolve(undefined),
      sources.nextReceipts ? readJson(sources.nextReceipts) : Promise.resolve(undefined),
    ]);

  const scope = catalogRaw === undefined ? undefined : catalog(catalogRaw);
  const receiptIndex = receiptsRaw === undefined ? undefined : new ReceiptIndex(parseReceipts(receiptsRaw), cutoff);
  const booksByLoan = new Map<string, Book[]>();
  if (bookSource) {
    for (const book of bookSource.books) {
      const key = book.lender + "/" + book.book;
      const list = booksByLoan.get(key) ?? [];
      list.push(book);
      booksByLoan.set(key, list);
    }
  }

  const credentials = credentialsRaw === undefined ? undefined : reduceReceipts(credentialsRaw, cutoff);
  if (credentials && credentials.handoff !== handoff) {
    throw new Error("early unloading collection references another handoff");
  }
  const nextArrival = nextRaw === undefined ? undefined : reduceReceipts(nextRaw, cutoff);
  if (nextArrival && nextArrival.handoff !== handoff) {
    throw new Error("next unloading collection references another handoff");
  }

  const inputs: RepackAudit["inputs"] = {
    handoff,
    changesInventory: hash(canonical(changesInventoryRaw)),
    catalog: catalogRaw === undefined ? null : hash(canonical(catalogRaw)),
    receipts: receiptsRaw === undefined ? null : hash(canonical(receiptsRaw)),
    credentials: credentialsRaw === undefined ? null : hash(canonical(credentialsRaw)),
    nextReceipts: nextRaw === undefined ? null : hash(canonical(nextRaw)),
  };

  const ordered = [...collection.instructions].sort((a, b) =>
    order(a.span.source, b.span.source) || a.span.start - b.span.start || a.span.end - b.span.end);
  const byId = new Map<string, FiledRepack[]>();
  for (const item of ordered) {
    const group = byId.get(item.id) ?? [];
    group.push(item);
    byId.set(item.id, group);
  }

  const originalPiece = (loan: Handoff, object: string): FiledPiece | undefined => {
    const list = booksByLoan.get(loan.lender + "/" + loan.book) ?? [];
    const chosen = list.find(book => book.proof === loan.proof && book.received === loan.received) ?? list[0];
    return chosen?.pieces.find(piece => piece.object === object);
  };

  const pairs: Array<{ raw: FiledRepack; finding: RepackInstructionFinding }> = ordered.map(raw => {
    const copies = byId.get(raw.id)!;
    const reasons = new Set<string>();
    const visible = raw.minute <= cutoff;
    if (!visible) reasons.add("after_cutoff");
    if (copies.length > 1 && copies.some(copy => canonical(contentOf(copy)) !== canonical(contentOf(raw)))) {
      reasons.add("duplicate_instruction_conflict");
    }
    let originalConfirmation: RepackInstructionFinding["originalConfirmation"];
    const loan = report.checked.find(row => row.book === raw.book);
    if (!loan) {
      reasons.add("unknown_book");
    } else {
      if (raw.lender !== loan.lender) reasons.add("lender_mismatch");
      if (raw.proof !== undefined && raw.proof !== loan.proof) reasons.add("proof_mismatch");
      if (!loan.crates.some(crate => crate.crate === raw.crate)) reasons.add("unknown_original_crate");
      if (raw.newCrate === raw.crate) reasons.add("new_crate_must_differ");
      if (raw.newSeal === raw.seal) reasons.add("new_seal_must_differ");
      for (const object of raw.objects) {
        const item = loan.items.find(row => row.object === object);
        if (!item) {
          reasons.add("original_item_mismatch");
          continue;
        }
        if (item.crate !== raw.crate) reasons.add("original_item_crate_mismatch");
        const filed = originalPiece(loan, object);
        if (filed && (filed.crate !== raw.crate || filed.seal !== raw.seal)) {
          reasons.add("original_seal_mismatch");
        }
      }
      if (scope) {
        const canonicalSeal = scope.crates.get(raw.crate)?.seal;
        if (!canonicalSeal) reasons.add("unknown_original_crate");
        else if (raw.seal !== canonicalSeal) reasons.add("original_seal_mismatch");
      }
      if (receiptIndex && loan.crates.some(crate => crate.crate === raw.crate) && loan.proof) {
        const exactSeal = scope?.crates.get(raw.crate)?.seal ?? raw.seal;
        const decision = receiptIndex.check(loan.book, raw.crate, exactSeal, loan.receiver,
          loan.proof, loan.received ?? raw.minute);
        originalConfirmation = { state: decision.state, witness: decision.witness };
        if (decision.state === "conflicting") reasons.add("original_confirmation_conflict");
      }
    }
    const reasonList = [...reasons].sort(order);
    const finding: RepackInstructionFinding = {
      id: raw.id, source: raw.span.source, span: raw.span, digest: raw.digest, minute: raw.minute,
      book: raw.book, lender: raw.lender, objects: [...raw.objects].sort(order),
      crate: raw.crate, seal: raw.seal, newCrate: raw.newCrate, newSeal: raw.newSeal,
      visible, status: !visible ? "pending" : reasonList.length ? "review" : "applied",
      reasons: reasonList, copies: copies.length, changeKey: changeKeyOf(raw),
      ...(originalConfirmation ? { originalConfirmation } : {}),
      ...(raw.proof !== undefined ? { proof: raw.proof } : {}),
      ...(raw.party !== undefined ? { party: raw.party } : {}),
    };
    return { raw, finding };
  });

  // Same original item claimed with two different destinations is a conflict,
  // not two independent changes.
  const originGroups = new Map<string, Array<{ raw: FiledRepack; finding: RepackInstructionFinding }>>();
  for (const pair of pairs) {
    if (pair.finding.status !== "applied") continue;
    const originKey = [pair.finding.book, [...pair.finding.objects].sort(order).join(","),
      pair.finding.crate, pair.finding.seal].join("|");
    const group = originGroups.get(originKey) ?? [];
    group.push(pair);
    originGroups.set(originKey, group);
  }
  for (const group of originGroups.values()) {
    const targets = new Set(group.map(pair => pair.finding.changeKey));
    if (targets.size > 1) {
      for (const pair of group) {
        pair.finding.status = "review";
        pair.finding.reasons = [...new Set([...pair.finding.reasons, "conflicting_repack_destination"])].sort(order);
      }
    }
  }

  const changeByKey = new Map<string, AppliedChange>();
  for (const pair of pairs) {
    const { raw, finding } = pair;
    if (finding.status !== "applied") continue;
    const existing = changeByKey.get(finding.changeKey);
    if (existing) {
      if (!existing.witnesses.includes(raw.id)) existing.witnesses.push(raw.id);
      const party = raw.party ?? raw.span.source;
      if (!existing.parties.includes(party)) existing.parties.push(party);
      existing.witnesses.sort(order);
      existing.parties.sort(order);
      continue;
    }
    changeByKey.set(finding.changeKey, {
      book: raw.book, objects: [...raw.objects].sort(order), fromCrate: raw.crate, fromSeal: raw.seal,
      toCrate: raw.newCrate, toSeal: raw.newSeal, minute: raw.minute, instruction: raw.id,
      witnesses: [raw.id], parties: [raw.party ?? raw.span.source],
      source: raw.span.source, span: raw.span, digest: raw.digest,
    });
  }
  const changes = [...changeByKey.values()].sort((a, b) =>
    order(a.book, b.book) || order(a.fromCrate, b.fromCrate) || order(a.toCrate, b.toCrate) ||
    a.minute - b.minute || order(a.instruction, b.instruction));

  const affectedBooks = new Set<string>(pairs.map(pair => pair.finding.book));
  for (const row of credentials?.candidates ?? []) affectedBooks.add(row.book);
  for (const row of nextArrival?.candidates ?? []) affectedBooks.add(row.book);

  const credentialOut: CredentialVerification[] = [];
  const credentialIgnored: CredentialVerification[] = [];
  const usableCredentials = new Map<string, CredentialVerification>();
  for (const row of credentials?.candidates ?? []) {
    const loan = report.checked.find(item => item.book === row.book);
    if (!loan) {
      credentialIgnored.push(credentialRow(row, "ignored", [], "unknown_book"));
    } else if (row.receiver !== loan.receiver) {
      credentialIgnored.push(credentialRow(row, "ignored", [], "wrong_destination"));
    } else if (row.proof !== loan.proof) {
      credentialIgnored.push(credentialRow(row, "ignored", [], "wrong_book_proof"));
    } else {
      const record = credentialRow(row, "verified", []);
      usableCredentials.set(row.receipt, record);
      credentialOut.push(record);
    }
  }

  const nextIgnored: Array<{ receipt: string; reason: string }> = [];
  const nextConfirmed: NextUnloadingConfirmed[] = [];
  const books: RepackBookRow[] = [];
  const globalProblems = new Set<string>();
  const checks: Record<string, boolean> = {
    mass_partition_balanced: true,
    early_credentials_verified: true,
    only_evidenced_in_transit: true,
    window_available: true,
    next_unloading_matches: true,
  };

  for (const loan of report.checked.filter(row => affectedBooks.has(row.book)).sort((a, b) => order(a.book, b.book))) {
    const bookProblems = new Set<string>();
    const bookFindings = pairs.map(pair => pair.finding).filter(finding => finding.book === loan.book);
    const reviewIds = [...new Set(
      bookFindings.filter(finding => finding.status === "review").map(finding => finding.id),
    )].sort(order);
    const bookChanges = changes.filter(change => change.book === loan.book);

    const objectChange = new Map<string, AppliedChange>();
    for (const change of bookChanges) {
      for (const object of change.objects) {
        if (objectChange.has(object)) bookProblems.add("object_repacked_twice");
        objectChange.set(object, change);
      }
    }

    const objectRows: RepackObjectRow[] = loan.items.map(item => {
      const change = objectChange.get(item.object);
      if (change) {
        return { object: item.object, mass: item.observedMass ?? 0, originalCrate: item.crate,
          originalSeal: change.fromSeal, disposition: "in_transit", effectiveCrate: change.toCrate,
          effectiveSeal: change.toSeal, changeId: change.instruction, reasons: [] };
      }
      return { object: item.object, mass: item.observedMass ?? 0, originalCrate: item.crate,
        disposition: "held_original", reasons: ["no_new_crate_evidence"] };
    });

    // Crate-level accounting: early credentials explain the pieces that left
    // before the swap; applied changes explain the pieces moving into new boxes.
    for (const crateFinding of loan.crates) {
      const crate = crateFinding.crate;
      if (credentials?.conflicts.has(loan.book + "/" + crate)) bookProblems.add("credential_conflict");
      const crateObjects = objectRows.filter(row => row.originalCrate === crate);
      const untouched = crateObjects.filter(row => row.disposition !== "in_transit");
      const rows = (credentials?.candidates ?? []).filter(row => row.book === loan.book && row.crate === crate &&
        usableCredentials.has(row.receipt));
      const unloaded = rows.filter(row => row.result === "unloaded");
      const credentialMass = unloaded.reduce((sum, row) => sum + row.mass, 0);
      const untouchedMass = untouched.reduce((sum, row) => sum + row.mass, 0);

      for (const row of unloaded) {
        for (const change of bookChanges.filter(change => change.fromCrate === crate)) {
          if (row.minute >= change.minute) bookProblems.add("early_credential_after_repack");
        }
      }

      if (rows.length > 0 && untouched.length > 0 && credentialMass === untouchedMass &&
          rows.every(row => row.result === "unloaded")) {
        const receipts = unloaded.map(row => row.receipt).sort(order);
        for (const row of untouched) {
          row.disposition = "already_unloaded";
          row.credentialReceipts = receipts;
          row.reasons = [];
        }
        for (const row of unloaded) {
          const record = usableCredentials.get(row.receipt)!;
          record.attributedObjects = [...untouched.map(item => item.object)].sort(order);
        }
      } else if (rows.length > 0 && untouched.length > 0) {
        for (const row of untouched) {
          row.disposition = "unverified_early";
          row.reasons = ["early_credential_mass_mismatch"];
        }
        bookProblems.add("early_credential_mass_mismatch");
        for (const row of rows) {
          const record = usableCredentials.get(row.receipt);
          if (record) {
            record.status = "ignored";
            record.reason = row.result === "declined" ? "declined_unload" : "mass_attribution_mismatch";
            const index = credentialOut.indexOf(record);
            if (index >= 0) credentialOut.splice(index, 1);
            credentialIgnored.push(record);
          }
        }
      } else if (rows.length > 0) {
        for (const row of rows) {
          const record = usableCredentials.get(row.receipt);
          if (record) {
            record.status = "ignored";
            record.reason = "no_piece_left_in_original_crate";
            const index = credentialOut.indexOf(record);
            if (index >= 0) credentialOut.splice(index, 1);
            credentialIgnored.push(record);
          }
        }
      }

      const partitionMass = crateObjects.reduce((sum, row) => sum + row.mass, 0);
      if (partitionMass !== crateFinding.total) bookProblems.add("mass_partition_balanced");
    }

    const scheduleRow = report.schedule.find(item => item.book === loan.book);
    const placement = scheduleRow?.chosen
      ? { bay: scheduleRow.chosen.bay, from: scheduleRow.chosen.from, to: scheduleRow.chosen.to }
      : undefined;
    const nextMass = objectRows.filter(row => row.disposition === "in_transit")
      .reduce((sum, row) => sum + row.mass, 0);
    if (bookChanges.length > 0 && !placement) bookProblems.add("window_missing");

    const newCrates = new Map<string, NewCrateWindowRow>();
    for (const change of bookChanges) {
      const existing = newCrates.get(change.toCrate);
      const mass = change.objects.reduce((sum, object) =>
        sum + (loan.items.find(item => item.object === object)?.observedMass ?? 0), 0);
      if (existing) {
        if (existing.seal !== change.toSeal) bookProblems.add("conflicting_new_seal");
        existing.mass += mass;
        existing.objects.push(...change.objects);
        existing.changeIds.push(change.instruction);
      } else {
        newCrates.set(change.toCrate, { crate: change.toCrate, seal: change.toSeal, mass,
          objects: [...change.objects].sort(order), changeIds: [change.instruction], state: "missing" });
      }
    }
    for (const group of newCrates.values()) {
      group.objects.sort(order);
      group.changeIds.sort(order);
    }

    if (placement) {
      if (scope) {
        const bay = scope.facilities.get(placement.bay);
        if (!bay) bookProblems.add("unknown_bay");
        else {
          if (bay.owner !== loan.receiver) bookProblems.add("wrong_destination");
          if (!bay.windows.some(window => contains(window, placement))) bookProblems.add("outside_availability");
          if (nextMass > bay.maximumMass) bookProblems.add("window_mass");
          const contract = scope.loans.get(loan.book);
          if (contract && placement.to - placement.from < contract.deposit) bookProblems.add("window_duration");
        }
      }
      if (cutoff >= placement.to) bookProblems.add("window_closed");
    }

    if (nextArrival) {
      const rows = (nextArrival.candidates ?? []).filter(row => row.book === loan.book);
      const acceptedByCrate = new Map<string, typeof rows>();
      for (const row of rows) {
        const reject = (reason: string) => nextIgnored.push({ receipt: row.receipt, reason });
        if (!placement) { reject("no_scheduled_handoff"); continue; }
        if (row.bay !== placement.bay || row.receiver !== loan.receiver) { reject("wrong_destination"); continue; }
        if (row.minute < placement.from || row.minute >= placement.to) { reject("outside_receiving_slot"); continue; }
        if (row.proof !== loan.proof) { reject("wrong_book_proof"); continue; }
        const group = newCrates.get(row.crate);
        if (!group) {
          reject(loan.crates.some(crate => crate.crate === row.crate)
            ? "repacked_original_crate" : "unregistered_crate");
          continue;
        }
        if (row.mass !== group.mass) { reject("mass_mismatch"); continue; }
        const accepted = acceptedByCrate.get(row.crate) ?? [];
        accepted.push(row);
        acceptedByCrate.set(row.crate, accepted);
      }
      for (const group of newCrates.values()) {
        const accepted = (acceptedByCrate.get(group.crate) ?? [])
          .sort((a, b) => a.minute - b.minute || order(a.receipt, b.receipt));
        const tokenConflict = nextArrival.conflicts.has(loan.book + "/" + group.crate);
        const resultConflict = accepted.some(row => row.result !== accepted[0]?.result);
        if (tokenConflict || resultConflict) {
          group.state = "conflict";
        } else if (accepted.length === 0) {
          group.state = "missing";
        } else {
          const first = accepted[0];
          group.state = first.result === "unloaded" ? "unloaded" : "deferred";
          group.receipt = first.receipt;
          group.reportedMass = first.mass;
        }
        nextConfirmed.push({ book: loan.book, crate: group.crate, receivingBay: placement?.bay ?? "",
          state: group.state, ...(group.receipt ? { receipt: group.receipt } : {}),
          ...(group.reportedMass !== undefined ? { reportedMass: group.reportedMass } : {}) });
        if (group.state !== "unloaded") checks.next_unloading_matches = false;
      }
    }

    if (bookProblems.size) {
      for (const code of bookProblems) globalProblems.add(code);
    }
    checks.mass_partition_balanced = checks.mass_partition_balanced && !bookProblems.has("mass_partition_balanced") &&
      !bookProblems.has("early_credential_mass_mismatch") && !bookProblems.has("object_repacked_twice");
    checks.early_credentials_verified = checks.early_credentials_verified &&
      !bookProblems.has("credential_conflict") && !bookProblems.has("early_credential_after_repack") &&
      objectRows.every(row => row.disposition !== "unverified_early");
    checks.only_evidenced_in_transit = checks.only_evidenced_in_transit &&
      objectRows.every(row => row.disposition !== "held_original" || row.changeId !== undefined) &&
      objectRows.filter(row => row.disposition === "in_transit")
        .every(row => Boolean(row.effectiveCrate && row.effectiveSeal && row.changeId));
    checks.window_available = checks.window_available &&
      !["window_missing", "unknown_bay", "wrong_destination", "outside_availability",
        "window_mass", "window_duration", "window_closed", "conflicting_new_seal"].some(code => bookProblems.has(code));

    books.push({
      book: loan.book, lender: loan.lender, receiver: loan.receiver, proof: loan.proof ?? "",
      state: bookProblems.size ? "conflict" : reviewIds.length ? "review" : "consistent",
      ...(placement ? { placement } : {}), nextMass, objects: objectRows,
      newCrates: [...newCrates.values()].sort((a, b) => order(a.crate, b.crate)),
      problems: [...bookProblems].sort(order), reviewIds,
    });
  }

  if (nextArrival) {
    for (const row of nextArrival.candidates ?? []) {
      if (!report.checked.some(loan => loan.book === row.book)) {
        nextIgnored.push({ receipt: row.receipt, reason: "unknown_book" });
      }
    }
  }

  const faults = [...collection.faults].sort((a, b) =>
    order(a.span.source, b.span.source) || a.span.start - b.span.start || a.span.end - b.span.end);
  const review = pairs.map(pair => pair.finding).filter(finding => finding.status === "review")
    .sort((a, b) => order(a.id, b.id) || a.source.localeCompare(b.source));
  const problems = [...globalProblems].sort(order);
  const consistency = {
    consistent: Object.values(checks).every(Boolean) && problems.length === 0,
    checks, problems,
  };

  return {
    format: "loan-repack-audit/1", handoff, cutoff, inputs, sources: collection.stamps,
    instructions: pairs.map(pair => pair.finding).sort((a, b) =>
      order(a.source, b.source) || a.span.start - b.span.start || order(a.id, b.id)),
    faults, review, changes, books,
    credentials: {
      verified: credentialOut.sort((a, b) => order(a.receipt, b.receipt)),
      ignored: credentialIgnored.sort((a, b) => order(a.receipt, b.receipt) || order(a.reason ?? "", b.reason ?? "")),
    },
    nextUnloading: nextArrival ? {
      confirmed: nextConfirmed.sort((a, b) => order(a.book, b.book) || order(a.crate, b.crate)),
      ignored: nextIgnored.sort((a, b) => order(a.receipt, b.receipt) || order(a.reason, b.reason)),
    } : null,
    consistency,
  };
}

export async function issueRepack(sources: RepackSources, cutoff: number, file: string) {
  const audit = await repackAudit(sources, cutoff);
  const envelope = { checksum: hash(canonical(audit)), audit };
  await writeOnce(file, envelope);
  return envelope;
}

export async function verifyRepack(sources: RepackSources, file: string) {
  const value = fields(await readJson(file), ["checksum", "audit"], "repack archive");
  const checksum = sha(value.checksum, "repack checksum");
  const audit = fields(value.audit, ["format", "handoff", "cutoff", "inputs", "sources", "instructions",
    "faults", "review", "changes", "books", "credentials", "nextUnloading", "consistency"], "repack audit");
  if (audit.format !== "loan-repack-audit/1" || hash(canonical(audit)) !== checksum) {
    throw new Error("repack archive payload or checksum does not match");
  }
  const reproduced = await repackAudit(sources, natural(audit.cutoff, "archived repack minute"));
  if (hash(canonical(reproduced)) !== checksum) {
    throw new Error("repack audit cannot be reproduced from those inputs");
  }
  return { verified: true as const, checksum };
}

/** Short entry name mirroring the `unloading` workflow's primary function. */
export const repack = repackAudit;
