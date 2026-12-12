type Fragment = { text: string; changed: boolean };
type EditDiff = { before: Fragment[]; after: Fragment[] };

const segmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
const graphemes = (text: string) => Array.from(segmenter.segment(text), ({ segment }) => segment);

const append = (fragments: Fragment[], text: string, changed: boolean) => {
  if (text === "") return;
  const last = fragments.at(-1);
  if (last?.changed === changed) last.text += text;
  else fragments.push({ text, changed });
};

export const brandEditDiff = (before: string, after: string): EditDiff => {
  const left = graphemes(before);
  const right = graphemes(after);
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  let endLeft = left.length;
  let endRight = right.length;
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft -= 1;
    endRight -= 1;
  }

  const diff: EditDiff = { before: [], after: [] };
  const shared = (text: string) => {
    append(diff.before, text, false);
    append(diff.after, text, false);
  };
  shared(left.slice(0, start).join(""));

  const rows = endLeft - start;
  const cols = endRight - start;
  if (rows === 0 || cols === 0 || rows * cols > 200_000) {
    append(diff.before, left.slice(start, endLeft).join(""), true);
    append(diff.after, right.slice(start, endRight).join(""), true);
  } else {
    const stride = cols + 1;
    const matches = new Uint16Array((rows + 1) * stride);
    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let col = cols - 1; col >= 0; col -= 1) {
        const at = row * stride + col;
        matches[at] =
          left[start + row] === right[start + col]
            ? 1 + (matches[at + stride + 1] ?? 0)
            : Math.max(matches[at + stride] ?? 0, matches[at + 1] ?? 0);
      }
    }
    let row = 0;
    let col = 0;
    while (row < rows && col < cols) {
      const old = left[start + row] ?? "";
      const current = right[start + col] ?? "";
      const at = row * stride + col;
      if (old === current) {
        shared(old);
        row += 1;
        col += 1;
      } else if ((matches[at + stride] ?? 0) >= (matches[at + 1] ?? 0)) {
        append(diff.before, old, true);
        row += 1;
      } else {
        append(diff.after, current, true);
        col += 1;
      }
    }
    append(diff.before, left.slice(start + row, endLeft).join(""), true);
    append(diff.after, right.slice(start + col, endRight).join(""), true);
  }

  shared(left.slice(endLeft).join(""));
  return diff;
};
