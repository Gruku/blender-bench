export function paginate<T>(items: T[], requested: string | undefined, size = 24) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const parsed = Number(requested);
  const page = Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, pages) : 1;
  return { page, pages, items: items.slice((page - 1) * size, page * size) };
}
