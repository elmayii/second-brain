// The Markdown of a node to elements of the page, never as HTML. What it knows: paragraphs, `##`, lists, quotes, tables,
// bold, code, links to https and [[id of a node]], which shows its name and goes to it. The rest is text. Only the
// `document` of the page is used, so that the tests run it with one of their own.
// shortcut: no nested lists and no images, until what a node says needs them.

const make = (tag, children = []) => {
  const element = document.createElement(tag);
  element.append(...children);
  return element;
};

/**
 * @param {string} text
 * @param {(id: string) => { id: string, name: string } | undefined} find the node of an id, if it is there
 * @param {(node: any) => void} go what a click on it does
 */
export function markdown(text, find, go) {
  const inline = (line) =>
    line.split(/(\*\*.+?\*\*|`[^`]+`|\[\[.+?\]\]|\[[^\]]+\]\(https:\/\/[^)\s]+\))/).flatMap((piece) => {
      if (/^\*\*.+\*\*$/.test(piece)) return make('strong', inline(piece.slice(2, -2)));
      if (/^`[^`]+`$/.test(piece)) return make('code', [piece.slice(1, -1)]);
      const node = find(/^\[\[(.+)\]\]$/.exec(piece)?.[1] ?? '');
      if (node) {
        const a = Object.assign(make('a', [node.name]), { href: `#${encodeURIComponent(node.id)}` });
        a.addEventListener('click', (event) => {
          event.preventDefault();
          go(node);
        });
        return a;
      }
      const link = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(piece);
      if (link) return Object.assign(make('a', [link[1]]), { href: link[2], target: '_blank', rel: 'noopener noreferrer' });
      return piece || [];
    });
  const row = (line, tag) => make('tr', line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => make(tag, inline(cell.trim()))));
  const table = ([head, ...rows]) => {
    if (/^[|\s:-]+$/.test(rows[0] ?? '')) rows.shift();
    return make('table', [make('thead', [row(head, 'th')]), make('tbody', rows.map((line) => row(line, 'td')))]);
  };
  const items = (tag, mark) => (lines) => make(tag, lines.map((line) => make('li', inline(line.replace(mark, '')))));
  // Each form by how its lines start. Lines in a row of the same form are one block, but for a heading, which is a line.
  const KINDS = [
    [/^## /, (lines) => lines.map((line) => make('h3', inline(line.slice(3))))],
    [/^> /, (lines) => make('blockquote', inline(lines.map((line) => line.slice(2)).join(' ')))],
    [/^- /, items('ul', /^- /)],
    [/^\d+\. /, (lines) => Object.assign(items('ol', /^\d+\. /)(lines), { start: parseInt(lines[0], 10) })],
    [/^\|/, table],
    [/^/, (lines) => make('p', inline(lines.join(' ')))],
  ];
  const blocks = [];
  let open = null;
  for (const line of text.split('\n')) {
    const kind = line.trim() ? KINDS.find(([start]) => start.test(line)) : null;
    if (!kind) open = null;
    else if (open?.kind === kind) open.lines.push(line);
    else blocks.push((open = { kind, lines: [line] }));
  }
  return blocks.flatMap(({ kind: [, build], lines }) => build(lines));
}
