export interface ClosureWarning {
  id: string;
  start: string;
  end: string;
  reason: string;
}

export type AskClosureConfirmation = (closures: ClosureWarning[]) => Promise<boolean>;

export async function readClosureWarning(response: Response): Promise<ClosureWarning[] | null> {
  if (response.status !== 409) return null;
  const body = await response
    .clone()
    .json()
    .catch(() => null);
  return body?.code === 'agenda_closed' && Array.isArray(body.closures) && body.closures.length
    ? body.closures
    : null;
}

/** Retry exactly the captured write. A closure added while the dialog was open
 * needs its own confirmation. Cancelling or changing scope ends the attempt. */
export async function withClosureConfirmation(
  write: (confirmedClosureIds?: string[]) => Promise<Response>,
  ask: AskClosureConfirmation,
  isCurrent: () => boolean = () => true,
): Promise<Response | null> {
  let confirmed: string[] | undefined;
  while (isCurrent()) {
    const response = await write(confirmed);
    const closures = await readClosureWarning(response);
    if (!closures || closures.every(({ id }) => confirmed?.includes(id))) return response;
    if (!isCurrent() || !(await ask(closures))) return null;
    confirmed = closures.map(({ id }) => id);
  }
  return null;
}
