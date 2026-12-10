import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { issue } from "../src/dispatch/archive.js";
import { contents } from "../src/wire/book.js";
import { encodeFrame, hash } from "../src/wire/frame.js";

/**
 * The Friday-window case from the task statement:
 *  - one loan book with two pieces in the original BoxN/TieN;
 *  - Plate is unloaded before the crate change (early credential, mass 500);
 *  - Vase's original seal is damaged and a complete repack note moves it to
 *    BoxF/TieF with new-crate evidence;
 *  - the second party's note arrives only half (truncated frame);
 *  - a further complete note fails the exact original seal/object match and
 *    must land in the review queue.
 */
export const HALF_CUT = 80;

export interface Scenario {
  root: string;
  path: (name: string) => string;
  close: () => Promise<void>;
  proof: string;
  handoffChecksum: string;
  catalogPath: string;
  inventoryPath: string;
  receiptsPath: string;
  planPath: string;
  handoffPath: string;
  changesInventoryPath: string;
  earlyPath: string;
  fridayPath: string;
  repackEnvelopePath: string;
  northChangesPath: string;
  atriumHalfPath: string;
  reviewChangesPath: string;
  bookStreamPath: string;
}

export function repackNote(overrides: Record<string, unknown>) {
  return {
    type: "repack",
    id: "Repack-Vase-01",
    book: "FridayLoan",
    lender: "North",
    minute: 44,
    objects: ["Vase"],
    crate: "BoxN",
    seal: "TieN",
    newCrate: "BoxF",
    newSeal: "TieF",
    ...overrides,
  };
}

export async function buildScenario(): Promise<Scenario> {
  const root = await mkdtemp(join(tmpdir(), "loan-repack-"));
  const path = (name: string) => join(root, name);
  const json = async (name: string, data: unknown) => writeFile(path(name), JSON.stringify(data));

  const catalog = {
    version: 1,
    edition: "FridayRepack",
    loans: [{
      book: "FridayLoan", lender: "North", receiver: "Atrium", from: 5, to: 120, deposit: 8,
      pieces: [
        { object: "Plate", crate: "BoxN", mass: 500, tolerance: 15, display: "Plate" },
        { object: "Vase", crate: "BoxN", mass: 500, tolerance: 15, display: "Vase" },
      ],
    }],
    crates: [{ crate: "BoxN", seal: "TieN", owner: "North", capacity: 1100 }],
    facilities: [
      { owner: "Atrium", bay: "Main", maximumMass: 2000, windows: [{ from: 45, to: 120 }] },
      { owner: "Atrium", bay: "Small", maximumMass: 700, windows: [{ from: 45, to: 120 }] },
    ],
  };
  const plan = {
    requests: [{
      id: "FridayDelivery", book: "FridayLoan", handling: "reserved",
      options: [
        { bay: "Small", from: 50, to: 62 },
        { bay: "Main", from: 51, to: 63 },
      ],
    }],
    unavailable: [],
  };

  const plate = { type: "piece", number: 1, object: "Plate", crate: "BoxN", seal: "TieN",
    mass: 500, condition: "clear", note: "Plate clear" };
  const vase = { type: "piece", number: 2, object: "Vase", crate: "BoxN", seal: "TieN",
    mass: 500, condition: "clear", note: "Vase clear" };
  const proof = contents([hash(JSON.stringify(plate)), hash(JSON.stringify(vase))]);
  const bookStream = Buffer.concat([
    encodeFrame({ type: "open", book: "FridayLoan", lender: "North", received: 16 }),
    encodeFrame(plate),
    encodeFrame(vase),
    encodeFrame({ type: "close", count: 2, contents: proof }),
  ]);
  await writeFile(path("loan.book"), bookStream);

  await json("catalog.json", catalog);
  await json("plan.json", plan);
  await json("books-inventory.json", { streams: [{ source: "NorthBook", file: "loan.book" }] });
  await json("receipts.json", { receipts: [{
    receipt: "OriginalBoxConfirm", book: "FridayLoan", crate: "BoxN", museum: "Atrium",
    seal: "TieN", proof, minute: 29, state: "confirmed",
  }] });

  const handoffPath = path("handoff.json");
  const handoff = await issue({
    catalog: path("catalog.json"), receipts: path("receipts.json"),
    inventory: path("books-inventory.json"), plan: path("plan.json"), width: 128,
  }, 35, handoffPath);

  const validNote = repackNote({ proof, party: "North", note: "原封 TieN 途中损坏，Vase 换装 BoxF/TieF" });
  await writeFile(path("north-changes.book"), encodeFrame(validNote));

  const halfNote = repackNote({
    id: "Repack-Plate-Half", minute: 45, objects: ["Plate"], newCrate: "BoxH", newSeal: "TieH",
    proof, party: "Atrium", note: "second party batch unfinished",
  });
  const halfFull = encodeFrame(halfNote);
  await writeFile(path("atrium-changes.book"), halfFull.subarray(0, HALF_CUT));

  const badSeal = repackNote({
    id: "Repack-BadSeal", minute: 46, seal: "TieDamaged", newCrate: "BoxG", newSeal: "TieG",
    proof, party: "Review", note: "claims an exact original seal that does not exist",
  });
  const badObject = repackNote({
    id: "Repack-BadObject", minute: 47, objects: ["Lantern"], newCrate: "BoxK", newSeal: "TieK",
    proof, party: "Review", note: "names an object never packed in the book",
  });
  await writeFile(path("review-changes.book"), Buffer.concat([encodeFrame(badSeal), encodeFrame(badObject)]));

  await json("changes-inventory.json", { streams: [
    { source: "NorthRepack", file: "north-changes.book" },
    { source: "AtriumRepack", file: "atrium-changes.book" },
    { source: "ReviewRepack", file: "review-changes.book" },
  ] });

  await json("early-unload.json", {
    format: "loan-unloading/1", handoff: handoff.checksum,
    receipts: [{ receipt: "EarlyPlate", book: "FridayLoan", crate: "BoxN", bay: "Main",
      receiver: "Atrium", proof, minute: 40, mass: 500, result: "unloaded" }],
  });
  await json("friday-unload.json", {
    format: "loan-unloading/1", handoff: handoff.checksum,
    receipts: [{ receipt: "FridayVase", book: "FridayLoan", crate: "BoxF", bay: "Main",
      receiver: "Atrium", proof, minute: 55, mass: 500, result: "unloaded" }],
  });

  return {
    root, path, close: () => rm(root, { recursive: true, force: true }),
    proof, handoffChecksum: handoff.checksum,
    catalogPath: path("catalog.json"),
    inventoryPath: path("books-inventory.json"),
    receiptsPath: path("receipts.json"),
    planPath: path("plan.json"),
    handoffPath,
    changesInventoryPath: path("changes-inventory.json"),
    earlyPath: path("early-unload.json"),
    fridayPath: path("friday-unload.json"),
    repackEnvelopePath: path("repack-audit.json"),
    northChangesPath: path("north-changes.book"),
    atriumHalfPath: path("atrium-changes.book"),
    reviewChangesPath: path("review-changes.book"),
    bookStreamPath: path("loan.book"),
  };
}

export function sourcesFor(s: Scenario, width: number) {
  return {
    report: s.handoffPath, changes: s.changesInventoryPath, width,
    catalog: s.catalogPath, inventory: s.inventoryPath, receipts: s.receiptsPath,
    credentials: s.earlyPath, nextReceipts: s.fridayPath,
  };
}
