export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render message content with Discord-grade Markdown:
 * - Fenced code blocks (with copy button)
 * - Inline code
 * - Bold, Italic, Strikethrough, Underline
 * - Spoiler tags ||secret|| (click to reveal!)
 * - @mentions & @everyone highlight
 * - Blockquotes & lists
 * - Universal custom emojis (:name:) with automatic jumbo mode
 */
export function renderMarkdown(rawText, emojiMap) {
  const text = String(rawText || '');
  if (!text) return '';

  const trimmed = text.trim();
  const emojiOnlyTokens = trimmed.split(/\s+/).filter(Boolean);
  const isJumbo =
    emojiOnlyTokens.length > 0 &&
    emojiOnlyTokens.length <= 8 &&
    emojiOnlyTokens.every(tok => /^:([a-z0-9_\u4e00-\u9fa5-]+):$/i.test(tok) && emojiMap.has(tok.slice(1, -1).toLowerCase()));

  if (isJumbo) {
    return emojiOnlyTokens
      .map(tok => {
        const name = tok.slice(1, -1).toLowerCase();
        const em = emojiMap.get(name);
        return `<img class="custom-emoji jumbo" src="${escapeHtml(em.image_url)}" alt=":${escapeHtml(name)}:" title=":${escapeHtml(name)}:" loading="lazy" />`;
      })
      .join('');
  }

  const codeBlocks = [];
  let processed = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || '', code: code.replace(/\n$/, '') });
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const inlineCodes = [];
  processed = processed.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(code);
    return `\u0000INLINECODE_${idx}\u0000`;
  });

  processed = escapeHtml(processed);

  // URLs
  processed = processed.replace(/(https?:\/\/[^\s<]+)/g, url => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
  });

  // Discord Spoiler ||text||
  processed = processed.replace(/\|\|(.+?)\|\|/g, '<span class="spoiler" title="点击显示剧透内容">$1</span>');

  // Bold, Underline, Strikethrough, Italic
  processed = processed.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  processed = processed.replace(/__(.+?)__/g, '<u>$1</u>');
  processed = processed.replace(/~~(.+?)~~/g, '<del>$1</del>');
  processed = processed.replace(/(^|[^\*])\*([^\*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // @mentions & @everyone / @here
  processed = processed.replace(/(^|\s)(@(?:everyone|here|[a-z0-9_.\u4e00-\u9fa5-]{2,24}))/gi, '$1<span class="mention">$2</span>');

  // Universal custom emojis :name:
  processed = processed.replace(/:([a-z0-9_\u4e00-\u9fa5-]+):/gi, (full, name) => {
    const em = emojiMap.get(name.toLowerCase());
    if (!em) return full;
    return `<img class="custom-emoji" src="${escapeHtml(em.image_url)}" alt=":${escapeHtml(em.name)}:" title=":${escapeHtml(em.name)}:" loading="lazy" />`;
  });

  const lines = processed.split('\n');
  const htmlLines = [];
  let inList = false;

  for (const line of lines) {
    if (line.startsWith('&gt; ')) {
      if (inList) { htmlLines.push('</ul>'); inList = false; }
      htmlLines.push(`<blockquote>${line.slice(5)}</blockquote>`);
    } else if (/^[-*]\s+/.test(line)) {
      if (!inList) { htmlLines.push('<ul>'); inList = true; }
      htmlLines.push(`<li>${line.replace(/^[-*]\s+/, '')}</li>`);
    } else {
      if (inList) { htmlLines.push('</ul>'); inList = false; }
      htmlLines.push(line === '' ? '<br>' : `<p>${line}</p>`);
    }
  }
  if (inList) htmlLines.push('</ul>');

  let out = htmlLines.join('');

  out = out.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_m, i) => `<code>${escapeHtml(inlineCodes[Number(i)])}</code>`);
  out = out.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, i) => {
    const blk = codeBlocks[Number(i)];
    return `<pre><button class="code-copy-btn" type="button" data-copy-code="1">复制</button><code>${escapeHtml(blk.code)}</code></pre>`;
  });

  return out;
}

export function formatFileSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 10 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const isToday = d.toDateString() === now.toDateString();
  if (isToday) return `今天 ${hh}:${mm}`;
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}/${day} ${hh}:${mm}`;
}
