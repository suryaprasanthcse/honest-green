// The caller supplies Git's --unified=0 diff for exactly one path.
function hunks(diff: string) {
  return diff
    .split("\n")
    .filter((line) => line.startsWith("@@ "))
    .map((line) => {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (!match) throw new Error("Invalid zero-context Git hunk");
      const oldCount = Number.parseInt(match[2] ?? "1", 10);
      const newCount = Number.parseInt(match[4] ?? "1", 10);
      return {
        start: Number.parseInt(match[1]!, 10) + Number(oldCount === 0),
        oldCount,
        newCount,
      };
    });
}

export function unchangedLines(
  lines: readonly number[],
  diff: string,
): number[] {
  const changes = hunks(diff);
  const mapped = [];
  let index = 0;
  let delta = 0;
  for (const line of [...lines].sort((left, right) => left - right)) {
    while (index < changes.length) {
      const change = changes[index]!;
      if (line < change.start + change.oldCount) break;
      delta += change.newCount - change.oldCount;
      index++;
    }
    const next = changes[index];
    if (!next || line < next.start) mapped.push(line + delta);
  }
  return mapped;
}
