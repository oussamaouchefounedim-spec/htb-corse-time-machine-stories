export type NetworkSearchItem<S, L> = { kind: "sub"; value: S } | { kind: "line"; value: L };

function normalize(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase();
}

/** Match network IDs and display names without changing source records or coordinates. */
export function searchNetworkItems<S extends { id: string; name: string }, L extends { id: string; name: string }>(
  items: readonly NetworkSearchItem<S, L>[],
  query: string,
  limit = 8,
): NetworkSearchItem<S, L>[] {
  const needle = normalize(query.trim());
  if (!needle || !Number.isInteger(limit) || limit < 1) return [];
  return items.flatMap((item) => {
    const id = normalize(item.value.id);
    const name = normalize(item.value.name);
    const rank = id === needle ? 0 : name === needle ? 1 :
      id.startsWith(needle) || name.startsWith(needle) ? 2 :
        id.includes(needle) || name.includes(needle) ? 3 : 99;
    return rank < 99 ? [{ item, rank }] : [];
  }).sort((a, b) => a.rank - b.rank ||
    a.item.value.name.localeCompare(b.item.value.name) ||
    a.item.value.id.localeCompare(b.item.value.id))
    .slice(0, limit).map(({ item }) => item);
}
