export function executedFileSeconds(log: string) {
  const executed = new Set<string>();
  const seconds = new Map<string, number>();
  const finished: string[] = [];
  for (const rawLine of log.split("\n")) {
    const line = rawLine
      .replace(/^\uFEFF?\d{4}-\d\d-\d\dT\S+Z /, "")
      .replaceAll(/\u001b\[[0-9;]*m/g, "");
    if (/^Verifying cached result without cache:/.test(line)) break;
    const task = /\bvp test run '([^']+)' (◉|○|⊘) /.exec(line);
    if (task) {
      if (task[2] !== "◉") executed.add(task[1]!);
      continue;
    }
    // File results precede their Duration; command headers can be interleaved.
    const file = /^\s*[✓×❯↓] (.+?) \(\d+ tests?\b/.exec(line);
    if (file) {
      finished.push(file[1]!);
      continue;
    }
    const duration = /^\s*Duration\s+(\d+(?:\.\d+)?)(ms|s)\s+\(/.exec(line);
    if (!duration) continue;
    const key = finished.shift();
    if (key && executed.delete(key))
      seconds.set(key, Number(duration[1]) / (duration[2] === "ms" ? 1000 : 1));
  }
  return seconds;
}
