/** Null-prototype lookup table: keys like "constructor" or "__proto__" can never resolve to Object.prototype members. */
export function dict<T>(o: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, o);
}
