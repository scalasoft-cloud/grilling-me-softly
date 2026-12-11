// A small Markdown renderer for Claude's replies: headings, paragraphs, lists (nested, numbered),
// code blocks, quotes, rules, tables, and inline bold, italic, strikethrough, code and links.
// It builds DOM nodes and sets text with textContent, never innerHTML, so nothing in a reply can
// inject markup or script into colleagues' browsers. Only http(s) links become links.

(function () {
  const h = (tag, cls) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  };

  // ---------- inline ----------
  // Order matters: code first (its content is literal), then links, then emphasis.
  const INLINE = [
    { re: /`([^`]+)`/, make: (m) => text(h("code"), m[1]) },
    {
      re: /\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/, // one level of parentheses inside the URL
      make: (m) => {
        if (!/^https?:\/\//i.test(m[2])) return document.createTextNode(m[1]);
        const a = h("a");
        a.href = m[2];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        return inline(a, m[1]);
      },
    },
    { re: /\*\*([^*]+?)\*\*|__([^_]+?)__/, make: (m) => inline(h("strong"), m[1] ?? m[2]) },
    { re: /~~([^~]+?)~~/, make: (m) => inline(h("del"), m[1]) },
    { re: /(?<![\w*])\*([^*\s][^*]*?)\*(?!\w)|(?<!\w)_([^_\s][^_]*?)_(?!\w)/, make: (m) => inline(h("em"), m[1] ?? m[2]) },
    {
      re: /https?:\/\/[^\s)<>]+[^\s)<>.,;:!?'"]/,
      make: (m) => {
        const a = h("a");
        a.href = m[0];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = m[0];
        return a;
      },
    },
  ];

  function text(el, value) {
    el.textContent = value;
    return el;
  }

  function inline(parent, source) {
    let rest = source;
    while (rest) {
      let best;
      for (const rule of INLINE) {
        const m = rule.re.exec(rest);
        if (m && (!best || m.index < best.m.index)) best = { m, rule };
      }
      if (!best) {
        parent.append(rest);
        break;
      }
      if (best.m.index) parent.append(rest.slice(0, best.m.index));
      parent.append(best.rule.make(best.m));
      rest = rest.slice(best.m.index + best.m[0].length);
    }
    return parent;
  }

  // ---------- blocks ----------
  const isFence = (l) => /^\s*(```|~~~)/.test(l);
  const isHeading = (l) => /^#{1,6}\s/.test(l);
  const isRule = (l) => /^\s*([-*_])(\s*\1){2,}\s*$/.test(l);
  const isQuote = (l) => /^\s*>/.test(l);
  const listItem = (l) => /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(l);
  const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isTableRule = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

  function render(source) {
    const root = h("div", "md");
    blocks(root, String(source).replace(/\r\n?/g, "\n").split("\n"));
    return root;
  }

  function blocks(parent, lines) {
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }
      if (isFence(line)) {
        const fence = line.trim().slice(0, 3);
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
        i++;
        const pre = h("pre");
        pre.append(text(h("code"), body.join("\n")));
        parent.append(pre);
        continue;
      }
      if (isHeading(line)) {
        const level = /^#+/.exec(line)[0].length;
        parent.append(inline(h(`h${Math.min(level + 2, 6)}`), line.replace(/^#+\s*/, "").replace(/\s#+\s*$/, "")));
        i++;
        continue;
      }
      if (isRule(line)) {
        parent.append(h("hr"));
        i++;
        continue;
      }
      if (isQuote(line)) {
        const body = [];
        while (i < lines.length && isQuote(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
        const quote = h("blockquote");
        blocks(quote, body);
        parent.append(quote);
        continue;
      }
      if (isTableRow(line) && i + 1 < lines.length && isTableRule(lines[i + 1])) {
        const table = h("table");
        const head = h("thead");
        const tr = h("tr");
        for (const c of cells(line)) tr.append(inline(h("th"), c));
        head.append(tr);
        table.append(head);
        const body = h("tbody");
        i += 2;
        while (i < lines.length && isTableRow(lines[i])) {
          const row = h("tr");
          for (const c of cells(lines[i])) row.append(inline(h("td"), c));
          body.append(row);
          i++;
        }
        table.append(body);
        const wrap = h("div", "table-wrap");
        wrap.append(table);
        parent.append(wrap);
        continue;
      }
      if (listItem(line)) {
        i = list(parent, lines, i);
        continue;
      }
      // A paragraph runs until a blank line or the start of another block.
      const para = [line.trim()];
      i++;
      while (i < lines.length && lines[i].trim() && !isFence(lines[i]) && !isHeading(lines[i]) && !isQuote(lines[i]) && !listItem(lines[i]) && !isRule(lines[i]) && !isTableRow(lines[i])) {
        para.push(lines[i++].trim());
      }
      const p = h("p");
      para.forEach((part, n) => {
        if (n) p.append(h("br"));
        inline(p, part);
      });
      parent.append(p);
    }
  }

  // A list, with items nested by indentation; continuation lines belong to the item above.
  function list(parent, lines, start) {
    const first = listItem(lines[start]);
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const el = h(ordered ? "ol" : "ul");
    if (ordered && parseInt(first[2], 10) !== 1) el.start = parseInt(first[2], 10);
    let i = start;
    const sameKind = (m) => /\d/.test(m[2]) === ordered;
    while (i < lines.length) {
      const m = listItem(lines[i]);
      if (!m || m[1].length < indent) break;
      if (m[1].length > indent) break;
      if (!sameKind(m)) break; // "1." after "-" starts a new list
      const li = h("li");
      const body = [m[3]];
      i++;
      while (i < lines.length && lines[i].trim()) {
        const sub = listItem(lines[i]);
        if (sub && sub[1].length <= indent) break;
        if (sub) break;
        if (!/^\s+/.test(lines[i])) break;
        body.push(lines[i++].trim());
      }
      body.forEach((part, n) => {
        if (n) li.append(h("br"));
        inline(li, part);
      });
      // Nested list under this item.
      if (i < lines.length && listItem(lines[i]) && listItem(lines[i])[1].length > indent) i = list(li, lines, i);
      el.append(li);
      // A blank line between items keeps the list going.
      const next = i + 1 < lines.length ? listItem(lines[i + 1]) : null;
      if (i < lines.length && !lines[i].trim() && next && next[1].length === indent && sameKind(next)) i++;
    }
    parent.append(el);
    return i;
  }

  window.renderMarkdown = render;
})();
