/**
 * The sim refused an act on the spot (not_visible, exhausted, wrong mode): it answered 202 with the record already settled ok:false,
 * and nothing moved. Such an act costs no energy and uses no visit action. A visitor paid 4 energy and a visit action for each
 * go_to at a body that had moved away (prod, 2026-12-04). `data` is the sim's /act answer, `{act: record}`.
 */
export function refusedAtOnce(data: unknown): boolean {
  const act = (data as { act?: { state?: unknown; outcome?: { ok?: unknown } } } | null)?.act;
  return act?.state === "settled" && act.outcome?.ok === false;
}
