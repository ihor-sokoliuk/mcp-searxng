// Illustrate continuation offsets for a Markdown page.
// Omit the continuation when the current page reaches the end of the text.
export function readPage(text, offset, limit) {
  const markdown = text.slice(offset, offset + limit);
  const next = offset + markdown.length;
  return {
    markdown,
    ...(next <= text.length ? { nextOffset: next } : {}),
  };
}
