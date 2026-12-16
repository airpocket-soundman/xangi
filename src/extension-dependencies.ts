/** Dependents are removed before their prerequisites. Unrelated extensions are preserved. */
export function extensionRemovalOrder(
  id: string,
  manifests: Array<{ id: string; dependencies?: string[] }>
): string[] {
  const result: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (current: string) => {
    if (visiting.has(current)) throw new Error(`Cyclic extension dependency: ${current}`);
    if (visited.has(current)) return;
    visiting.add(current);
    for (const manifest of manifests) {
      if (manifest.dependencies?.includes(current)) visit(manifest.id);
    }
    visiting.delete(current);
    visited.add(current);
    result.push(current);
  };
  visit(id);
  return result;
}
