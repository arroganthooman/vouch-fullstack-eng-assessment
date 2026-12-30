import { createHash } from 'node:crypto'

/** Small in-process LRU. Lost on restart, which is acceptable for this service. */
export class LruCache<V> {
  private readonly map = new Map<string, V>()
  constructor(private readonly max = 200) {}

  get(key: string): V | undefined {
    const v = this.map.get(key)
    if (v !== undefined) {
      this.map.delete(key)
      this.map.set(key, v)
    }
    return v
  }

  set(key: string, value: V): void {
    this.map.delete(key)
    this.map.set(key, value)
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!)
  }
}

export function hashKey(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
