import { checkName, nameKey, numbered, suffixed } from "../names.ts";

export type Actor = "owner" | "member";
type Label = "owners" | "team" | null;
type Ref = string;
type Input =
  | { op: "folder"; parent: Ref; name: string }
  | { op: "upload"; parent: Ref; name: string; text: string }
  | { op: "rename"; id: Ref; name: string }
  | { op: "overlap"; id: Ref }
  | { op: "move" | "copy"; id: Ref; parent: Ref }
  | { op: "replace"; text: string }
  | { op: "trash" | "restore"; id: Ref }
  | { op: "audience"; id: Ref; label: Label }
  | { op: "empty"; count: number }
  | { op: "undo"; batch: Ref };
export type Command = Input & { step: Ref; actor: Actor };
export type Outcome = "changed" | "not_found" | "not_allowed" | "invalid_state";
export type Entry = Readonly<{
  id: Ref;
  parent: Ref | null;
  name: string;
  qualified: boolean;
  kind: "file" | "folder";
  label: Label;
  text: string | null;
  trashGate: "team" | "owners" | null;
}>;

const folder = (id: Ref, parent: Ref | null, name: string, label: Label): Entry => ({
  id,
  parent,
  name,
  qualified: false,
  kind: "folder",
  label,
  text: null,
  trashGate: null,
});

const starting = [
  folder("root", null, "", "team"),
  folder("company", "root", "Company", "team"),
  folder("clients", "root", "Clients", "team"),
  folder("money", "root", "Money", "owners"),
  folder("money.invoices", "money", "Invoices", "owners"),
  folder("money.quotes", "money", "Quotes", "owners"),
  folder("money.bills", "money", "Bills and receipts", "owners"),
  folder("mail", "root", "From mail", "owners"),
  folder("unfiled", "root", "Unfiled", "team"),
  {
    ...folder("brief", "company", "Brief.md", null),
    kind: "file",
    text: "First draft",
  } satisfies Entry,
];

export const diskName = (entry: Entry, realId: (id: Ref) => string) =>
  entry.qualified ? suffixed(entry.name, realId(entry.id)) : entry.name;

export function pairedRenames(command: Extract<Command, { op: "overlap" }>) {
  return [
    {
      op: "rename",
      id: command.id,
      actor: "owner",
      step: command.step,
      name: `Shared-${command.step}.txt`,
    },
    {
      op: "rename",
      id: command.id,
      actor: "member",
      step: `${command.step}.next`,
      name: `Filed-${command.step}.txt`,
    },
  ] as const satisfies ReadonlyArray<Command>;
}

type Inverse = Readonly<{ before: Entry; after: Entry; used?: true }>;
export class FilesModel {
  readonly entries = new Map(starting.map((entry) => [entry.id, entry]));
  readonly versions = new Set(["First draft"]);
  docVersion = 1;
  readonly renames = new Map<Ref, Inverse>();

  ancestry(entry: Entry): Array<Entry> {
    const parent = entry.parent === null ? undefined : this.entries.get(entry.parent);
    return parent === undefined ? [entry] : [...this.ancestry(parent), entry];
  }

  inTrash(entry: Entry) {
    return this.ancestry(entry).some((part) => part.trashGate !== null);
  }

  reach(entry: Entry): "owners" | "team" {
    return this.ancestry(entry).some(
      (part) => part.label === "owners" || part.trashGate === "owners",
    )
      ? "owners"
      : "team";
  }

  sees(actor: Actor, entry: Entry) {
    return actor === "owner" || this.reach(entry) === "team";
  }

  place(entry: Entry, actor?: Actor, numberClashes = false) {
    const siblings = [...this.entries.values()].filter(
      (other) => other.id !== entry.id && other.parent === entry.parent && other.trashGate === null,
    );
    const matching = (name: string) =>
      siblings.filter((other) => nameKey(other.name) === nameKey(name));
    const visibleClash = (name: string) =>
      actor !== undefined && matching(name).some((other) => this.sees(actor, other));
    let name = entry.name;
    if (numberClashes) {
      for (let n = 2; visibleClash(name); n++) name = numbered(entry.name, n);
    } else if (visibleClash(name)) {
      return false;
    }
    this.entries.set(entry.id, { ...entry, name, qualified: matching(name).length > 0 });
    return true;
  }

  descendants(entry: Entry) {
    return [...this.entries.values()].filter((other) =>
      this.ancestry(other).some((part) => part.id === entry.id),
    );
  }

  apply(command: Exclude<Command, { op: "overlap" }>): Outcome {
    const { actor, step } = command;
    const entry = "id" in command ? this.entries.get(command.id) : undefined;
    const parent = "parent" in command ? this.entries.get(command.parent) : undefined;
    const name = "name" in command ? checkName(command.name) : undefined;
    if (typeof name === "object") return "invalid_state";
    if (
      "id" in command &&
      (entry === undefined ||
        !this.sees(actor, entry) ||
        (command.op === "restore" ? entry.trashGate === null : this.inTrash(entry)))
    )
      return "not_found";
    if ("parent" in command) {
      if (parent === undefined || !this.sees(actor, parent) || this.inTrash(parent))
        return "not_found";
      if (parent.kind !== "folder") return "invalid_state";
    }
    switch (command.op) {
      case "folder":
      case "upload": {
        const made = folder(step, command.parent, name!, null);
        if (command.op === "upload") {
          this.place({ ...made, kind: "file", text: command.text }, actor, true);
          this.versions.add(command.text);
        } else if (!this.place(made, actor)) {
          return "invalid_state";
        }
        break;
      }
      case "rename": {
        const before = entry!;
        if (name === before.name) break;
        if (!this.place({ ...before, name: name! }, actor)) return "invalid_state";
        this.renames.set(step, { before, after: this.entries.get(before.id)! });
        break;
      }
      case "move":
      case "copy": {
        const before = entry!;
        if (this.ancestry(parent!).some((part) => part.id === before.id)) return "invalid_state";
        if (command.op === "move" && before.parent === command.parent) break;
        const there = {
          ...before,
          id: command.op === "copy" ? step : before.id,
          parent: command.parent,
        };
        const landed =
          this.reach(before) === "owners" && this.reach(there) === "team"
            ? { ...there, label: "owners" as const }
            : there;
        if (!this.place(landed, actor, command.op === "copy")) return "invalid_state";
        break;
      }
      case "replace": {
        const brief = this.entries.get("brief")!;
        this.docVersion++;
        this.versions.add(command.text);
        this.entries.set(brief.id, { ...brief, text: command.text });
        break;
      }
      case "trash": {
        const top = entry!;
        if (actor === "member") {
          const hidden = this.descendants(top).filter(
            (child) => !this.inTrash(child) && !this.sees(actor, child),
          );
          const hiddenIds = new Set(hidden.map((child) => child.id));
          for (const child of hidden) {
            if (hiddenIds.has(child.parent!)) continue;
            this.place({ ...child, parent: top.parent, label: "owners" });
          }
        }
        this.entries.set(top.id, { ...top, trashGate: this.reach(top) });
        break;
      }
      case "restore": {
        const before = entry!;
        const chain = this.ancestry(before);
        const slot = chain.findIndex((part) => part.trashGate !== null);
        const home = chain[slot - 1]!;
        const there = { ...before, parent: home.id, trashGate: null };
        const landed =
          home.id !== before.parent ||
          (before.trashGate === "owners" && this.reach(there) === "team")
            ? { ...there, label: "owners" as const }
            : there;
        if (!this.place(landed, actor)) return "invalid_state";
        break;
      }
      case "empty": {
        if (actor !== "owner") return "not_allowed";
        const slots = [...this.entries.values()].filter((item) => item.trashGate !== null);
        if (slots.length !== command.count) return "invalid_state";
        for (const item of [...this.entries.values()].filter((item) => this.inTrash(item)))
          this.entries.delete(item.id);
        break;
      }
      case "audience": {
        const before = entry!;
        const order = ["owners", null, "team"];
        if (actor === "member" && order.indexOf(before.label) < order.indexOf(command.label))
          return "not_allowed";
        this.entries.set(before.id, { ...before, label: command.label });
        break;
      }
      case "undo": {
        const rename = this.renames.get(command.batch);
        if (rename === undefined) return "not_found";
        const current = this.entries.get(rename.after.id);
        if (current === undefined || !this.sees(actor, current)) return "not_found";
        if (rename.used || current !== rename.after) return "invalid_state";
        if (!this.place({ ...current, name: rename.before.name }, actor)) return "invalid_state";
        this.renames.set(command.batch, { ...rename, used: true });
        break;
      }
    }
    return "changed";
  }
}

export function generate(seed: number, length = 28): Array<Command> {
  let state = seed >>> 0;
  const pick = (size: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
  const oneOf = <T>(values: ReadonlyArray<T>) => values[pick(values.length)]!;
  const model = new FilesModel();
  const commands: Array<Command> = [];
  let paired = false;
  const names = ["Plans", "plans", "Café", "Cafe\u0301", "Brochure", "Letter"];
  for (let index = 1; index <= length; index++) {
    const actor = oneOf(["owner", "member"] as const);
    const all = [...model.entries.values()];
    const work = all.filter((item) => item.id.startsWith("s"));
    const live = work.filter((item) => !model.inTrash(item));
    const folders = live.filter((item) => item.kind === "folder");
    const files = live.filter((item) => item.kind === "file");
    const slots = work.filter((item) => item.trashGate !== null);
    const target = oneOf(["company", "company", ...folders.map((item) => item.id)]);
    const id = oneOf([...live.map((item) => item.id), "missing"]);
    const text = `seed-${seed}-version-${index}`;
    const roll = pick(100);
    const prior = commands.at(-1);
    let input: Input;
    if (
      !paired &&
      prior?.op === "upload" &&
      prior.parent === "company" &&
      model.entries.has(prior.step)
    ) {
      input = { op: "overlap", id: prior.step };
      paired = true;
    } else if (prior?.op === "rename" && roll < 35) input = { op: "undo", batch: prior.step };
    else if (roll < 16) input = { op: "folder", parent: target, name: oneOf(names) };
    else if (roll < 34) input = { op: "upload", parent: target, name: `${oneOf(names)}.txt`, text };
    else if (roll < 46) input = { op: "rename", id, name: oneOf(names) };
    else if (roll < 56) input = { op: "move", id, parent: target };
    else if (roll < 63)
      input = {
        op: "copy",
        id: oneOf([...files.map((item) => item.id), "missing"]),
        parent: target,
      };
    else if (roll < 69) input = { op: "replace", text };
    else if (roll < 79) input = { op: "trash", id };
    else if (roll < 85)
      input = { op: "restore", id: oneOf([...slots.map((item) => item.id), "missing"]) };
    else if (roll < 89) input = { op: "empty", count: slots.length + Number(pick(4) === 0) };
    else if (roll < 97)
      input = {
        op: "audience",
        id,
        label:
          model.entries.get(id)?.kind === "folder"
            ? oneOf(["team", "owners"])
            : oneOf([null, "owners"]),
      };
    else input = { op: "undo", batch: "missing" };
    const command = { ...input, step: `s${index}`, actor };
    if (command.op === "overlap") {
      for (const rename of pairedRenames(command)) model.apply(rename);
    } else model.apply(command);
    commands.push(command);
  }
  return commands;
}
