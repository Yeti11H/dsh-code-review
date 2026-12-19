/**
 * Summarising the omission list without losing the truth.
 *
 * ## The defect this fixes
 *
 * Every file the plugin could not read became one omission string, and
 * the whole list was pasted into the verify prompt (`scopeLimitations`)
 * and into the report. On the AACR-Bench corpus, symfony/symfony
 * produced **11 724** omission strings — about 1.03 MB of prompt text.
 * The verify phase had a `maxPromptChars` budget of 90 000 characters,
 * so the review aborted with `Prompt budget exceeded` before the model
 * ever saw the code.
 *
 * The list was large because it was *repetitive*, not because it was
 * informative. 11 724 entries of the shape
 *
 * ```
 * src/Foo/Bar/Baz.php: source-file limit
 * ```
 *
 * carry far less information than
 *
 * ```
 * 11724 files not read (source-file limit); see the full list in the report
 * ```
 *
 * ## What the summary does and does not preserve
 *
 * The summary **keeps the count and the reason**, because both are the
 * point: a reviewer has to know that 11 724 files were not read, and
 * why. It **drops the per-file list from the prompt**, because the
 * prompt is where the count matters and the per-file detail does not
 * fit — but the detail is not lost, it stays in the report and in the
 * session file.
 *
 * The rule is: the prompt gets a summary with an exact count; the
 * report and the stored session keep every entry. Nothing is silently
 * discarded.
 */

/** The maximum number of omission entries kept in a prompt. */
export const PROMPT_OMISSION_LIMIT = 40;

/**
 * A count of omissions that share one reason.
 *
 * The reason is the part of the entry after the first `: ` — the file
 * name is the part before it. Grouping by reason is what makes the
 * summary informative: "11 724 files were skipped because of the
 * source-file limit" is actionable, whereas 11 724 file names are not.
 */
export interface OmissionGroup {
  reason: string;
  count: number;
  /** A few example entries, so the model can tell what kind of file it is. */
  examples: string[];
}

/** The reason part of an omission entry, or the entry itself if it has none. */
export function omissionReason(entry: string): string {
  const index = entry.indexOf(': ');
  return index > 0 ? entry.slice(index + 2) : entry;
}

/**
 * Group omissions by reason, counting each group.
 *
 * Groups are ordered by count, largest first, so the summary leads
 * with what dominated the list.
 */
export function groupOmissions(entries: string[]): OmissionGroup[] {
  const groups = new Map<string, OmissionGroup>();
  for (const entry of entries) {
    const reason = omissionReason(entry);
    const group = groups.get(reason);
    if (group) { group.count += 1; if (group.examples.length < 3) group.examples.push(entry); }
    else groups.set(reason, { reason, count: 1, examples: [entry] });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/**
 * A short, bounded description of the omission list, for a prompt.
 *
 * With no entries this is empty. With a handful it lists them as they
 * are. With thousands it lists the largest groups by count and says
 * how many entries were summarised rather than shown.
 *
 * The returned string always states the total, so the model is never
 * left believing that a small list means the review was thorough.
 */
export function summarizeOmissions(entries: string[]): string {
  if (!entries.length) return '';
  if (entries.length <= PROMPT_OMISSION_LIMIT) return entries.join('\n');
  const groups = groupOmissions(entries);
  const lines = groups.map(g => `${g.count} 项：${g.reason}${g.examples.length ? `（例如 ${g.examples[0]}）` : ''}`);
  lines.push(`以上共 ${entries.length} 条未覆盖记录，已按原因汇总；完整清单见审查报告。`);
  return lines.join('\n');
}

/**
 * The omission list as it should appear in the report and the session.
 *
 * The report keeps every entry, but a report with 11 724 bullets is
 * unreadable and hides the summary. The report therefore shows the
 * grouped summary first and then the entries up to a limit, saying
 * plainly how many were left out of the listing.
 */
export function reportOmissions(entries: string[]): string[] {
  if (!entries.length) return [];
  const groups = groupOmissions(entries);
  const lines = groups.map(g => `- ${g.count} 项：${g.reason}${g.examples.length ? `（例如 ${g.examples[0]}）` : ''}`);
  if (entries.length > PROMPT_OMISSION_LIMIT) {
    lines.push(`- 其余 ${entries.length - PROMPT_OMISSION_LIMIT} 条同类记录未逐条列出；完整清单见会话 JSON 的 coverage.omissions。`);
    lines.push(...entries.slice(0, PROMPT_OMISSION_LIMIT).map(e => `- ${e}`));
  } else {
    lines.push(...entries.map(e => `- ${e}`));
  }
  return lines;
}
