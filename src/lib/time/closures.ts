/** The agenda closures a visit runs into: the one rule behind the server's refusal and the staff
 *  warnings on screen. A closure that only touches the visit's edge does not count. */
export function overlappingClosures<T extends { start: Date | string; end: Date | string }>(
  closures: readonly T[],
  start: number,
  end: number,
): T[] {
  return closures.filter((c) => start < +new Date(c.end) && +new Date(c.start) < end);
}
