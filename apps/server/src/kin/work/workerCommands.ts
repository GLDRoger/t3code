type RunWorker = (input: string) => Promise<void>;
export const kinWorkerCommands: ReadonlyMap<string, RunWorker> = new Map<string, RunWorker>([
  [
    "__kin-statement",
    () => import("./statements/statementWorker.ts").then((m) => m.runStatementWorker()),
  ],
  [
    "__kin-bill-cutter",
    (input) => import("./billCutterWorker.ts").then((m) => m.runBillCutterWorker(input)),
  ],
  [
    "__kin-statement-check",
    (input) => import("./statements/statementCheck.ts").then((m) => m.runStatementCheck(input)),
  ],
]);
