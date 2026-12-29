/** Shared pill class name for a status tone. */
export function pillClass(tone: string | null | undefined): string {
  return tone ? "pill " + tone : "pill";
}
