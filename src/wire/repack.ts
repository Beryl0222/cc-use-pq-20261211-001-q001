import { fields, id, list, natural, sha, unique } from "../catalog/schema.js";
import type { Span, WireItem } from "./frame.js";
import { loadInventory, readFrameStream, resolveStreamPath, type FileStamp } from "./intake-files.js";
import type { IntakeFault } from "./book.js";

/**
 * A formally arrived crate-change note (换箱说明).
 * `crate`/`seal` name the exact original box and seal; `newCrate`/`newSeal`
 * carry the replacement evidence. `objects` lists the original pieces moved.
 */
export interface RepackInstruction {
  type: "repack";
  id: string;
  book: string;
  lender: string;
  minute: number;
  objects: string[];
  crate: string;
  seal: string;
  newCrate: string;
  newSeal: string;
  proof?: string;
  party?: string;
  note?: string;
}

export interface FiledRepack extends RepackInstruction {
  span: Span;
  digest: string;
}

export interface RepackCollection {
  instructions: FiledRepack[];
  faults: IntakeFault[];
  stamps: FileStamp[];
}

const maxObjects = 64;

export function repackEntry(payload: unknown): RepackInstruction {
  if (!payload || typeof payload !== "object" || !("type" in payload)) {
    throw new Error("record missing type");
  }
  const data = fields(payload, ["type", "id", "book", "lender", "minute", "objects",
    "crate", "seal", "newCrate", "newSeal", "proof", "party", "note"], "repack instruction");
  if (data.type !== "repack") {
    throw new Error("not a crate-change instruction");
  }
  const objects = list(data.objects, maxObjects, raw => id(raw, "original object"));
  unique(objects, object => object, "object within repack");
  const instruction: RepackInstruction = {
    type: "repack",
    id: id(data.id, "repack id"),
    book: id(data.book, "book"),
    lender: id(data.lender, "lender"),
    minute: natural(data.minute, "repack minute"),
    objects,
    crate: id(data.crate, "original crate"),
    seal: id(data.seal, "original seal"),
    newCrate: id(data.newCrate, "new crate"),
    newSeal: id(data.newSeal, "new seal"),
  };
  if (typeof data.proof === "string") {
    instruction.proof = sha(data.proof, "book proof");
  }
  if (typeof data.party === "string") {
    instruction.party = id(data.party, "repack party");
  }
  if (typeof data.note === "string") {
    if (Buffer.byteLength(data.note) > 1200 || data.note.includes("\0")) {
      throw new Error("invalid repack note");
    }
    instruction.note = data.note;
  }
  return instruction;
}

/**
 * Collects valid repack frames from the same length-prefixed stream protocol
 * as book intake. Chunk boundaries are irrelevant: the FrameReader emits the
 * same spans and records at every read width.
 */
export class RepackIntake {
  readonly instructions: FiledRepack[] = [];
  readonly faults: IntakeFault[] = [];

  receive(item: WireItem) {
    if (item.kind === "fault") {
      this.faults.push({ span: item.span, reason: "wire:" + item.reason });
      return;
    }
    try {
      const instruction = repackEntry(item.payload);
      this.instructions.push({ ...instruction, span: item.span, digest: item.digest });
    } catch (error) {
      this.faults.push({ span: item.span,
        reason: error instanceof Error ? error.message : "invalid repack record" });
    }
  }
}

export async function collectRepackStreams(file: string, width: number): Promise<RepackCollection> {
  if (natural(width, "read width", 65_536) === 0) {
    throw new Error("read width must be positive");
  }
  const { directory, entries } = await loadInventory(file);
  const intake = new RepackIntake();
  const stamps: FileStamp[] = [];
  const files = new Set<string>();
  for (const entry of entries) {
    const target = await resolveStreamPath(directory, entry.file);
    if (files.has(target)) {
      throw new Error("same source file is listed more than once");
    }
    files.add(target);
    const stamp = await readFrameStream(directory, entry, width, item => intake.receive(item));
    stamps.push(stamp);
  }
  return { instructions: intake.instructions, faults: intake.faults, stamps };
}

/** Alias following the `collectBooks` naming of the book intake. */
export const collectRepacks = collectRepackStreams;
